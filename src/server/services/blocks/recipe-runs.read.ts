import { env } from '~/env/server';
import { logToAxiom, safeError } from '~/server/logging/client';
import type { KeySet, RelayEntity } from '~/server/services/blocks/recipe-runs.origin-sig';
import { kyselyWrite } from '~/server/db/kyselyDb';
import {
  JwksFetcher,
  pgSeqStore,
  SeqGuard,
  verifyOrigin,
} from '~/server/services/blocks/recipe-runs.origin-sig';
import { outboundFetch } from '~/server/utils/fetch-timeout';

/**
 * The recipe runner loop's reads of data.civitai.com's recipe-runs app: URNs from the index,
 * record bodies from the registry relay. Neither call carries a token. Contract: portable-data
 * `docs/contracts/platform-wire.md` § 7.3.
 *
 * A read never says a record is absent: an error, a timeout or a short answer is `complete: false`.
 * What the loop does with what an incomplete read did return depends on the step:
 * - pickup and in-flight reconcile act on the URNs and bodies it did get, each checked by status
 *   and pipe, and leave the rest for the next tick;
 * - run requests skip the pipe for the tick when the run bodies are incomplete, or when the runs
 *   list is incomplete and short of the scan window; an incomplete list that fills the window, and
 *   an incomplete report list or report read, are used as they are (a report with no body gets no
 *   run);
 * - closing a run on a re-pinned recipe needs a complete fresh pipe read and closes nothing without
 *   one; the tick's pipe read skips a pipe the read did not return; the mirror's shadow check, for a
 *   run or pipe the read did not return, leaves the final mirror and its verdict for the next tick.
 *
 * Every body is origin-checked (`recipe-runs.origin-sig.ts`) before the loop sees it. A record that
 * fails is left out; one signed under a kid the key set cannot yet judge is left out and listed in
 * `pending`. The read stays complete unless the key set could not be had or every requested record
 * was refused (see `getRecords`). To the loop a record left out is one it was not sent this tick: a
 * run left out only costs a resend that run-request answers `unchanged`.
 */

export const RECIPE_RUNS_SCHEMAS = {
  pipe: 'urn:schema:data.civitai.com:recipe-pipe@v1',
  report: 'urn:schema:data.civitai.com:recipe-report@v1',
  run: 'urn:schema:data.civitai.com:recipe-run@v1',
  verdict: 'urn:schema:data.civitai.com:recipe-verdict@v1',
} as const;

const INDEX_PREFIX = 'urn:data.civitai.com:recipe-runs/indexes/';
export type RecipeRunsIndex = 'runs' | 'reports' | 'verdicts';

const READ_TIMEOUT_MS = 10_000;
/** The engine clamps `limit` to 1..200. */
const INDEX_PAGE = 200;
/** URNs per registry subscribe: each is a query parameter, so the URL stays well under limits. */
const SUBSCRIBE_CHUNK = 50;

export interface IndexList {
  urns: string[];
  complete: boolean;
}
export interface RecordRead {
  records: Map<string, Record<string, unknown>>;
  complete: boolean;
  /**
   * URNs the relay sent whose signing kid the key set cannot judge yet (a key rotated in since the
   * last fetch): left out of `records` for now. A caller that acts on a record being absent must
   * check this set first (`requestRuns` does; `stillShadow` reads any absent record as unread).
   */
  pending: Set<string>;
}

export interface RecipeRunsReader {
  /** URNs from an index, following its cursor up to `cap`; reaching the cap is incomplete. */
  listIndex(
    index: RecipeRunsIndex,
    opts: { filter?: Record<string, string>; dir: 'asc' | 'desc'; cap: number }
  ): Promise<IndexList>;
  /**
   * The bodies of `urns` of one schema, origin-checked. A URN the relay does not send makes the read
   * incomplete; one whose signature fails is left out and the read stays complete (see `getRecords`).
   */
  getRecords(schema: string, urns: string[]): Promise<RecordRead>;
}

function readConfig() {
  const { RECIPE_RUNS_INDEX_URL, RECIPE_RUNS_REGISTRY_URL } = env;
  if (!RECIPE_RUNS_INDEX_URL || !RECIPE_RUNS_REGISTRY_URL) return null;
  return {
    index: RECIPE_RUNS_INDEX_URL.replace(/\/+$/, ''),
    registry: RECIPE_RUNS_REGISTRY_URL.replace(/\/+$/, ''),
  };
}

export const isRecipeRunsReadConfigured = () => readConfig() !== null;

const log = (message: string, payload: Record<string, unknown>, error?: unknown) =>
  logToAxiom({
    name: 'recipe-runs-read',
    type: 'error',
    message,
    payload,
    error: error === undefined ? undefined : safeError(error),
  });

async function listIndex(
  base: string,
  index: RecipeRunsIndex,
  opts: { filter?: Record<string, string>; dir: 'asc' | 'desc'; cap: number }
): Promise<IndexList> {
  const urns: string[] = [];
  let cursor: string | undefined;
  try {
    while (urns.length < opts.cap) {
      const res = await outboundFetch(`${base}/query`, {
        timeoutMs: READ_TIMEOUT_MS,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          index: `${INDEX_PREFIX}${index}`,
          filter: filterNode(opts.filter),
          sort: { field: 'at', dir: opts.dir },
          limit: Math.min(INDEX_PAGE, opts.cap - urns.length),
          cursor,
        }),
      });
      // 503 (partition not live), 404 (unknown index) and 409 (not adopted) are incomplete, not empty.
      if (!res.ok) {
        log('recipe-runs index refused', { index, status: res.status });
        return { urns, complete: false };
      }
      const body = (await res.json()) as { urns?: unknown; cursor?: unknown; ended?: unknown };
      if (body.ended) {
        log('recipe-runs index answer ended', { index });
        return { urns, complete: false };
      }
      if (!Array.isArray(body.urns) || !body.urns.every((u) => typeof u === 'string')) {
        log('recipe-runs index answer malformed', { index });
        return { urns, complete: false };
      }
      urns.push(...(body.urns as string[]));
      if (typeof body.cursor !== 'string' || !body.cursor) return { urns, complete: true };
      // An empty page that still has a cursor would page forever.
      if (!body.urns.length) return { urns, complete: false };
      cursor = body.cursor;
    }
  } catch (error) {
    log('recipe-runs index failed', { index }, error);
    return { urns, complete: false };
  }
  return { urns, complete: false };
}

/** One `eq` node, or an `and` of them: the engine takes exactly one operator per node. */
function filterNode(filter: Record<string, string> | undefined) {
  const nodes = Object.entries(filter ?? {}).map(([field, value]) => ({ eq: { [field]: value } }));
  return nodes.length === 0 ? undefined : nodes.length === 1 ? nodes[0] : { and: nodes };
}

/**
 * The records an event stream holds so far: each `upsert` sets its entity (`urn`, `schemas`, `rev`,
 * `body`, `meta`) under its URN, so the last upsert is the one checked; each `delete` drops it. `done`
 * once the relay sends `live` (complete) or `end`/`error` (incomplete).
 */
export function parseSubscribeStream(
  text: string,
  records = new Map<string, RelayEntity>()
): {
  records: Map<string, RelayEntity>;
  done: 'live' | 'ended' | null;
  /** The partial last frame, to prepend to the next chunk. */
  rest: string;
} {
  // The last frame may be partial until its blank line arrives.
  const frames = text.split(/\r?\n\r?\n/);
  const rest = frames.pop() ?? '';
  for (const frame of frames) {
    let event = 'message';
    const data: string[] = [];
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    if (event === 'live') return { records, done: 'live', rest };
    if (event === 'end' || event === 'error') return { records, done: 'ended', rest };
    if ((event !== 'upsert' && event !== 'delete') || !data.length) continue;
    let payload: { urn?: unknown; entity?: Partial<RelayEntity> & { urn?: unknown } };
    try {
      payload = JSON.parse(data.join('\n'));
    } catch {
      continue; // its URN then counts as missing, so the read is incomplete
    }
    if (event === 'delete') {
      if (typeof payload?.urn === 'string') records.delete(payload.urn);
      continue;
    }
    const entity = payload?.entity;
    if (typeof entity?.urn !== 'string') continue;
    if (entity.body && typeof entity.body === 'object') {
      records.set(entity.urn, {
        urn: entity.urn,
        schemas: entity.schemas,
        rev: entity.rev,
        body: entity.body as Record<string, unknown>,
        meta: entity.meta && typeof entity.meta === 'object' ? entity.meta : undefined,
      });
    } else {
      // A later upsert with no body must not leave an earlier body standing for the URN.
      records.delete(entity.urn);
    }
  }
  return { records, done: null, rest };
}

interface EntityRead {
  entities: Map<string, RelayEntity>;
  complete: boolean;
}

async function subscribeOnce(base: string, schema: string, urns: string[]): Promise<EntityRead> {
  const empty = new Map<string, RelayEntity>();
  const params = new URLSearchParams({ schema });
  for (const urn of urns) params.append('urn', urn);
  const controller = new AbortController();
  try {
    const res = await outboundFetch(`${base}/subscribe?${params}`, {
      timeoutMs: READ_TIMEOUT_MS,
      headers: { accept: 'text/event-stream' },
      signal: controller.signal,
    });
    // 410 (gone from the relay's window) is incomplete like any other refusal, never absent.
    if (!res.ok || !res.body) {
      log('recipe-runs registry refused', { status: res.status });
      return { entities: empty, complete: false };
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const records = new Map<string, RelayEntity>();
    // Each frame is parsed once: only the partial tail is carried into the next chunk.
    let rest = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (value) rest += decoder.decode(value, { stream: true });
      // A stream that closes before `live` is incomplete.
      const parsed = parseSubscribeStream(done ? `${rest}\n\n` : rest, records);
      rest = parsed.rest;
      if (parsed.done || done) {
        controller.abort();
        const complete = parsed.done === 'live' && urns.every((u) => records.has(u));
        return { entities: records, complete };
      }
    }
  } catch (error) {
    controller.abort();
    log('recipe-runs registry failed', { schema }, error);
    return { entities: empty, complete: false };
  }
}

export interface OriginCheck {
  keys: KeySet;
  seqs?: SeqGuard;
}

/**
 * The bodies of `urns`, each checked against its origin signature. A record that fails is left out
 * and logged (`recipe-runs record refused`), and the read stays complete, so one bad record cannot
 * stall a pipe. A record under a kid the key set cannot judge yet is left out, logged the same way
 * (`kid_pending`) and listed in `pending`, and it too leaves the read complete, so a relay writer
 * minting fresh kids cannot stall reads. Keys that cannot be had, or every requested record refused,
 * make it incomplete. Records for URNs not asked for are dropped.
 */
async function getRecords(
  base: string,
  schema: string,
  urns: string[],
  origin: OriginCheck
): Promise<RecordRead> {
  const records = new Map<string, Record<string, unknown>>();
  const pending = new Set<string>();
  let complete = true;
  let sent = 0;
  let refused = 0;
  let unrequested = 0;
  for (let i = 0; i < urns.length; i += SUBSCRIBE_CHUNK) {
    const chunk = urns.slice(i, i + SUBSCRIBE_CHUNK);
    const asked = new Set(chunk);
    const part = await subscribeOnce(base, schema, chunk);
    complete &&= part.complete;
    for (const [urn, entity] of part.entities) {
      if (!asked.has(urn)) {
        unrequested += 1;
        continue;
      }
      sent += 1;
      const checked = await verifyOrigin(entity, origin.keys, origin.seqs);
      if (checked.ok) {
        records.set(urn, entity.body);
        continue;
      }
      if (checked.code === 'kid_pending') pending.add(urn);
      else refused += 1;
      if (checked.code === 'keys_unavailable' || checked.code === 'seq_unavailable')
        complete = false;
      logToAxiom({
        name: 'recipe-runs-read',
        type: 'error',
        message: 'recipe-runs record refused',
        payload: { schema, urn, code: checked.code },
      });
    }
  }
  if (unrequested > 0) {
    logToAxiom({
      name: 'recipe-runs-read',
      type: 'error',
      message: 'recipe-runs unrequested records dropped',
      payload: { schema, count: unrequested },
    });
  }
  if (sent > 0 && refused === sent) complete = false;
  return { records, complete, pending };
}

const defaultOrigin: OriginCheck = {
  keys: new JwksFetcher(),
  seqs: new SeqGuard(pgSeqStore(kyselyWrite)),
};

let warnedUnconfigured = false;

/** The live reader, or null (logged once per process) when either read URL is unset. */
export function recipeRunsReader(origin: OriginCheck = defaultOrigin): RecipeRunsReader | null {
  const config = readConfig();
  if (!config) {
    if (!warnedUnconfigured) {
      warnedUnconfigured = true;
      logToAxiom({
        name: 'recipe-runs-read',
        type: 'warning',
        message:
          'recipe-runs reads skipped: RECIPE_RUNS_INDEX_URL or RECIPE_RUNS_REGISTRY_URL is not set',
      });
    }
    return null;
  }
  return {
    listIndex: (index, opts) => listIndex(config.index, index, opts),
    getRecords: (schema, urns) => getRecords(config.registry, schema, urns, origin),
  };
}
