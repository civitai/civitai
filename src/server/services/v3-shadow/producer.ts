import { createHash } from 'crypto';
import {
  submitV3Prediction,
  V3_CLICKHOUSE_TABLE,
  V3_SOURCE_REF_PATTERN,
  v3ProducerCanWrite,
  v3SourceRef,
  v3SubjectRoute,
  type V3Prediction,
  type V3SubjectType,
} from '@civitai/db-queries/v3-shadow';
import { clickhouse } from '~/server/clickhouse/client';
import { dbKV } from '~/server/db/db-helpers';
import { kyselyWrite } from '~/server/db/kyselyDb';
import { type FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import { logToAxiom, safeError } from '~/server/logging/client';
import { v3ShadowCounter } from '~/server/prom/v3-shadow.metrics';
import { REDIS_KEYS, redis } from '~/server/redis/client';
import { createTtlMemo } from '~/server/utils/ttl-memoize';

/**
 * The contract every V3 shadow producer runs through. Nothing here turns a producer on: each one needs its
 * migration applied (checked at runtime), its Flipt brake enabled, and its config row set.
 *
 * - Brake: a Flipt boolean with no rollouts (a rollout keeps answering after `enabled` goes off), read at
 *   submit, at the callback and at write.
 * - Config: `KeyValue` row `v3-shadow:<producer>`, `{ samplePercent, dailyRowCap, dailySpendCap }`. Missing or
 *   invalid refuses every submit.
 * - Budget: one row and the submit's spend are reserved in `redis` before the submit, so in-flight work counts.
 * - Output: a label_store prediction under the producer's own question, then a ClickHouse row.
 * - Route: `general` from v3_route judges a subject by what the database holds. A training_entry is judged by its
 *   model, version and owner only, never by the scan of the entry itself: a training producer applies the entry's
 *   own scan result before submitting, and `general` does not mean that scan passed.
 */

const NAME = /^[a-z][a-z0-9_]*$/;
const DAY_SECONDS = 24 * 60 * 60;
const CONFIG_TTL_MS = 60_000;
const READY_TTL_MS = 60_000;

export type V3ProducerConfig = {
  samplePercent: number;
  dailyRowCap: number;
  dailySpendCap: number;
};

export type V3Refusal =
  | 'store_not_ready'
  | 'brake'
  | 'cap_unset'
  | 'sampled_out'
  | 'restricted'
  | 'row_cap'
  | 'spend_cap'
  | 'budget_unavailable';

export type V3Reservation = { day: string; spend: number };
export type V3Admission =
  | { ok: true; reservation: V3Reservation }
  | { ok: false; reason: V3Refusal };

export const v3QuestionKey = (surface: string, head: string) => `v3.${surface}.${head}`;

/** Null unless every field is a usable number: an unset cap refuses rather than defaulting. */
export function parseV3Config(value: unknown): V3ProducerConfig | null {
  if (!value || typeof value !== 'object') return null;
  const { samplePercent, dailyRowCap, dailySpendCap } = value as Record<string, unknown>;
  const count = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
  if (typeof samplePercent !== 'number' || !(samplePercent >= 0 && samplePercent <= 100))
    return null;
  if (!count(dailyRowCap) || !count(dailySpendCap)) return null;
  return { samplePercent, dailyRowCap, dailySpendCap };
}

/** The same subject is always in or always out for a producer, so a retry cannot re-roll. */
export function inV3Sample(producer: string, subjectKey: string, samplePercent: number) {
  const n = createHash('sha256').update(`${producer}:${subjectKey}`).digest().readUInt32BE(0);
  return n / 2 ** 32 < samplePercent / 100;
}

// Both keys share a hash tag, so the script runs on one cluster slot. 0 = reserved, 1 = row cap, 2 = spend cap.
export const RESERVE_SCRIPT = `
local rows = tonumber(redis.call('GET', KEYS[1]) or '0')
local spent = tonumber(redis.call('GET', KEYS[2]) or '0')
if rows + 1 > tonumber(ARGV[1]) then return 1 end
if spent + tonumber(ARGV[3]) > tonumber(ARGV[2]) then return 2 end
redis.call('INCRBY', KEYS[1], '1')
redis.call('EXPIRE', KEYS[1], ARGV[4])
redis.call('INCRBY', KEYS[2], ARGV[3])
redis.call('EXPIRE', KEYS[2], ARGV[4])
return 0
`;
export const RELEASE_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 1 then redis.call('DECRBY', KEYS[1], '1') end
if redis.call('EXISTS', KEYS[2]) == 1 then redis.call('DECRBY', KEYS[2], ARGV[1]) end
return 0
`;

export const budgetKeys = (producer: string, day: string) =>
  [
    `${REDIS_KEYS.V3_SHADOW.BUDGET}:{${producer}:${day}}:rows`,
    `${REDIS_KEYS.V3_SHADOW.BUDGET}:{${producer}:${day}}:spend`,
  ] as const;

export type V3ProducerDeps = {
  storeReady: () => Promise<boolean>;
  brakeReleased: (flag: FLIPT_FEATURE_FLAGS) => Promise<boolean>;
  readConfig: (key: string) => Promise<unknown>;
  /** v3_route: anything but 'general' is restricted, and F writes nothing restricted. */
  subjectRoute: (subjectType: string, subjectId: string) => Promise<string>;
  evalScript: (script: string, keys: string[], args: string[]) => Promise<unknown>;
  submit: (p: V3Prediction) => ReturnType<typeof submitV3Prediction>;
  insertRow: (row: V3ClickHouseRow) => Promise<void>;
  deleteRow: (key: V3ClickHouseKey) => Promise<void>;
  now: () => Date;
};

export type V3ClickHouseKey = Pick<
  V3ClickHouseRow,
  'subjectType' | 'subjectId' | 'sourceRef' | 'question'
>;

export type V3ClickHouseRow = {
  sourceRef: string;
  subjectType: string;
  subjectId: string;
  question: string;
  surface: string;
  value: string;
  confidence: number;
  scores: Record<string, number>;
  v1Value: string;
  workflowId: string;
  /** UTC, 'YYYY-MM-DD hh:mm:ss.sss'. */
  createdAt: string;
};

const storeReadyMemo = createTtlMemo(() => v3ProducerCanWrite(kyselyWrite), READY_TTL_MS);

const defaultDeps: V3ProducerDeps = {
  storeReady: storeReadyMemo,
  brakeReleased: (flag) => isFlipt(flag),
  readConfig: (key) => dbKV.get(key),
  // primary: the router must see a hold the moment it lands.
  subjectRoute: (subjectType, subjectId) => v3SubjectRoute(kyselyWrite, subjectType, subjectId),
  evalScript: (script, keys, args) => redis.eval(script, { keys, arguments: args }),
  submit: (p) => submitV3Prediction(kyselyWrite, p),
  insertRow: async (row) => {
    if (!clickhouse) return;
    await clickhouse.insert({
      table: V3_CLICKHOUSE_TABLE,
      values: [row],
      format: 'JSONEachRow',
      clickhouse_settings: { async_insert: 1, wait_for_async_insert: 1 },
    });
  },
  deleteRow: async (key) => {
    if (!clickhouse) return;
    await clickhouse.command({
      query: `DELETE FROM ${V3_CLICKHOUSE_TABLE} WHERE subjectType = {subjectType:String}
        AND subjectId = {subjectId:String} AND sourceRef = {sourceRef:String} AND question = {question:String}`,
      query_params: key,
    });
  },
  now: () => new Date(),
};

export type V3ProducerDef = {
  /** Metrics label, config key and budget key. */
  name: string;
  surface: string;
  head: string;
  /** The head's content sha (`ratingHeadSha`); a new head is a new sourceRef on the same producer. */
  sha: string;
  brake: FLIPT_FEATURE_FLAGS;
};

export type V3Write = {
  subjectType: V3SubjectType;
  subjectId: string;
  contentHash: string;
  value: string;
  confidence: number;
  scores: Record<string, number>;
  /**
   * V1's answer for the same subject in the head's class vocabulary (the producer maps it), '' when V1 has none.
   * The Lab reads value != v1Value as a disagreement.
   */
  v1Value: string;
  workflowId: string;
  predictedAt: Date;
};

export function defineV3Producer(def: V3ProducerDef, deps: V3ProducerDeps = defaultDeps) {
  for (const [field, value] of Object.entries({
    name: def.name,
    surface: def.surface,
    head: def.head,
  }))
    if (!NAME.test(value)) throw new Error(`V3 producer ${field} "${value}" must match ${NAME}`);
  // The Lab compares against ratingHeadSha's 12 hex; any other hash would read as head drift forever.
  if (!/^[0-9a-f]{12}$/.test(def.sha))
    throw new Error(`V3 producer sha "${def.sha}" is not 12 hex`);

  const question = v3QuestionKey(def.surface, def.head);
  const sourceRef = v3SourceRef(def.head, def.sha, def.surface);
  if (!V3_SOURCE_REF_PATTERN.test(sourceRef))
    throw new Error(`V3 producer source ref "${sourceRef}" is not <head>@<sha>/<surface>`);
  const count = (stage: 'submit' | 'callback' | 'write', result: string) =>
    v3ShadowCounter.inc({ producer: def.name, stage, result });
  const config = createTtlMemo(
    async () => parseV3Config(await deps.readConfig(`v3-shadow:${def.name}`)),
    CONFIG_TTL_MS
  );

  async function gate(): Promise<V3Refusal | null> {
    // A store that cannot answer is not ready: refuse rather than throw into the V1 path.
    if (!(await deps.storeReady().catch(() => false))) return 'store_not_ready';
    if (!(await deps.brakeReleased(def.brake))) return 'brake';
    return null;
  }

  /**
   * Call before submitting work for one subject. On ok, the row and `spend` are already counted; call
   * `release` if the submit then fails, so a workflow that never ran gives its budget back.
   */
  async function admit(args: {
    subjectType: V3SubjectType;
    subjectId: string;
    spend: number;
  }): Promise<V3Admission> {
    const refuse = (reason: V3Refusal): V3Admission => {
      count('submit', reason);
      return { ok: false, reason };
    };
    if (!Number.isSafeInteger(args.spend) || args.spend < 0)
      throw new Error(`V3 spend must be a whole non-negative number, got ${args.spend}`);
    const closed = await gate();
    if (closed) return refuse(closed);
    const cfg = await config().catch(() => null);
    if (!cfg) return refuse('cap_unset');
    if (!inV3Sample(def.name, `${args.subjectType}:${args.subjectId}`, cfg.samplePercent))
      return refuse('sampled_out');
    const route = await deps
      .subjectRoute(args.subjectType, args.subjectId)
      .catch(() => 'restricted');
    if (route !== 'general') return refuse('restricted');

    const day = deps.now().toISOString().slice(0, 10);
    let code: unknown;
    try {
      code = await deps.evalScript(
        RESERVE_SCRIPT,
        [...budgetKeys(def.name, day)],
        [
          String(cfg.dailyRowCap),
          String(cfg.dailySpendCap),
          String(args.spend),
          String(2 * DAY_SECONDS),
        ]
      );
    } catch (e) {
      logToAxiom({
        type: 'error',
        name: 'v3-shadow',
        message: 'budget unavailable',
        producer: def.name,
        error: safeError(e),
      });
      return refuse('budget_unavailable');
    }
    if (Number(code) === 1) return refuse('row_cap');
    if (Number(code) === 2) return refuse('spend_cap');
    if (Number(code) !== 0) return refuse('budget_unavailable');
    count('submit', 'admitted');
    return { ok: true, reservation: { day, spend: args.spend } };
  }

  async function release(reservation: V3Reservation) {
    await deps
      .evalScript(
        RELEASE_SCRIPT,
        [...budgetKeys(def.name, reservation.day)],
        [String(reservation.spend)]
      )
      .catch((e) =>
        logToAxiom({
          type: 'error',
          name: 'v3-shadow',
          message: 'budget release failed',
          producer: def.name,
          error: safeError(e),
        })
      );
  }

  /** At the callback, before any work on the result: false = drop it. */
  async function callbackOpen() {
    const closed = await gate();
    count('callback', closed ?? 'open');
    return !closed;
  }

  /** Records one result: label_store first, then ClickHouse only if label_store took it. */
  async function write(row: V3Write) {
    const closed = await gate();
    if (closed) {
      count('write', closed);
      return closed;
    }
    const { status, error } = await deps.submit({
      subjectType: row.subjectType,
      subjectId: row.subjectId,
      contentHash: row.contentHash,
      question,
      value: row.value,
      modelRef: `${def.head}@${def.sha}`,
      sourceRef,
      predictedAt: row.predictedAt,
      confidence: row.confidence,
      scores: row.scores,
      detail: { workflowId: row.workflowId },
    });
    if (status !== 'recorded') {
      count('write', status);
      if (status === 'rejected')
        logToAxiom({
          type: 'error',
          name: 'v3-shadow',
          message: 'prediction rejected',
          producer: def.name,
          error,
        });
      return status;
    }
    try {
      await deps.insertRow({
        sourceRef,
        subjectType: row.subjectType,
        subjectId: row.subjectId,
        question,
        surface: def.surface,
        value: row.value,
        confidence: row.confidence,
        scores: row.scores,
        v1Value: row.v1Value,
        workflowId: row.workflowId,
        createdAt: row.predictedAt.toISOString().slice(0, 23).replace('T', ' '),
      });
    } catch (e) {
      // The label_store row stands; the run's undo deletes it with the rest.
      count('write', 'clickhouse_error');
      logToAxiom({
        type: 'error',
        name: 'v3-shadow',
        message: 'ClickHouse row not written',
        producer: def.name,
        error: safeError(e),
      });
      return status;
    }
    // The sweep finds subjects only through label_store and deletes ClickHouse first, so a subject that left general
    // and was swept between submit and the insert above would keep this row. Checked after the insert: a subject
    // that leaves general later still has its label_store row, and the sweep removes both.
    const key = { subjectType: row.subjectType, subjectId: row.subjectId, sourceRef, question };
    const route = await deps.subjectRoute(row.subjectType, row.subjectId).catch(() => 'restricted');
    if (route !== 'general') {
      await deps.deleteRow(key).catch((e) =>
        logToAxiom({
          type: 'error',
          name: 'v3-shadow',
          message: 'ClickHouse row of a restricted subject not deleted',
          producer: def.name,
          payload: { subjectType: row.subjectType, subjectId: row.subjectId },
          error: safeError(e),
        })
      );
      count('write', 'restricted');
      return 'restricted';
    }
    count('write', 'recorded');
    return status;
  }

  return { name: def.name, question, sourceRef, admit, release, callbackOpen, write };
}

export type V3Producer = ReturnType<typeof defineV3Producer>;
