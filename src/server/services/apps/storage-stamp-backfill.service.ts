// App Storage STAMP BACKFILL: a standing sweep that stamps each production document with no
// `schema_major` (written before writes stamped, or by a write that could not resolve its major)
// with the major its body was written under, inferred from its last write. The serve-time reader
// (`storage-serve-time.ts`) serves an unstamped body as stored, and the serve-time approve guard
// ({@link assertServeTimeStamped}) refuses to migrate a collection holding one, so an app's sweep
// must have no pending rows before `app-blocks-storage-serve-time` goes on for it.
//
// THE RULE ({@link createStampInference}). Approve makes a version's manifest the enforced one
// (`approveRequest`'s `app_blocks` write) before `finaliseOnsiteApprove` sets `reviewedAt`, and an
// approve can fail after that write or be late-held and approved again hours later. So a write is
// AMBIGUOUS between its LOWER candidate (the latest approval reviewed at or before it) and any
// approval whose request existed at the write (`createdAt <= updated_at < reviewedAt`): only the
// request's creation bounds when its manifest could first have been enforced. An ambiguous body is
// stamped LOW: replaying a major's steps on a body already in its shape changes nothing, EXCEPT a
// `remove`/`erase` of a field the newer schema still allows (it deletes whenever present). So it is
// stamped with the highest candidate whose steps would remove a value it holds AND whose schema it
// satisfies; otherwise LOW. A write before any approval that declares the collection takes the
// FIRST approval that does (the write path's major 1). Left NULL (`no_major`) only when no approval
// declares the collection at all.
//
// GATED by its own per-app flag `app-blocks-storage-stamp-backfill`, read fail-closed (absent, off
// or unreadable: nothing runs), never by serve time. One row per (app, collection) in
// `app_storage_stamp_backfill_runs` (main database, MANUAL-APPLY
// `20271230120000_app_storage_stamp_backfill_runs`); while the table is missing nothing happens.
// STANDING: the `run-storage-stamp-backfill` job (re)opens a row for each declared collection of a
// flagged app that holds an unstamped document (a finished row included, so a raced or late write
// is swept again), then claims and advances open rows (token, heartbeat, stale re-claim, attempt
// cap), each page idempotent. A row of an app whose flag is off is touched, never claimed, so it
// rotates behind the others.
import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { dbRead, dbWrite } from '~/server/db/client';
import { logToAxiom } from '~/server/logging/client';
import type {
  DocStoreMaintenance,
  MigrationCursor,
  StampDecision,
} from '~/server/services/apps/doc-store';
import { getDocStoreMaintenance } from '~/server/services/apps/doc-store-maintenance.instance';
import { firstSchemaFailure } from '~/server/services/apps/doc-store-schema';
import {
  DocStoreMigrationPendingError,
  isDocStoreError,
} from '~/server/services/apps/doc-store.types';
import {
  FAILURE_SAMPLES_KEPT,
  readAppFlag,
  STORAGE_RUN_MAX_ATTEMPTS,
  STORAGE_RUN_MAX_PAGES,
  STORAGE_RUN_PAGE,
  STORAGE_RUN_STALE_MINUTES,
  TRANSIENT_STORE_CODES,
} from '~/server/services/apps/storage-run-shared';
import type {
  ApprovedManifest,
  CollectionMajors,
} from '~/server/services/apps/storage-schema-majors';
import {
  currentCollectionMajors,
  deriveCollectionMajors,
  manifestHistoryAsOf,
} from '~/server/services/apps/storage-schema-majors';
import { applyMigrationOps } from '~/server/services/apps/storage-schema-migrations';
import { isMissingTableError } from '~/server/services/blocks/missing-table-error';
import {
  APP_STORAGE_ALL_FEATURES_ON,
  parseManifestStorage,
} from '~/shared/constants/block-storage.constants';

/** Runs the job advances per invocation at most. */
export const STAMP_BACKFILL_JOB_BATCH = 10;

export type StampSkipCode = 'no_major';

/** An approved publish request, with when its request was created (the earliest approve attempt). */
export type StampApproval = ApprovedManifest & { createdAt: Date | null };

/**
 * An app's approved publish requests from the PRIMARY, with each request's creation, for the
 * inference: the history must hold every approval the stamped documents came after.
 */
export function readStampHistory(appBlockId: string): Promise<StampApproval[]> {
  // primary: a replica can lack an approval a stamped document was written after.
  return dbWrite.appBlockPublishRequest.findMany({
    where: { appBlockId, status: 'approved' },
    select: { id: true, manifest: true, reviewedAt: true, createdAt: true },
  });
}

/** Approvals in review order: `reviewedAt` (a missing one first), then id (`manifestHistory`'s). */
function reviewOrder<T extends ApprovedManifest>(approved: readonly T[]): T[] {
  return [...approved].sort((a, b) => {
    const at = (a.reviewedAt?.getTime() ?? 0) - (b.reviewedAt?.getTime() ?? 0);
    return at !== 0 ? at : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

const holds = (data: Record<string, unknown>, path: string) =>
  applyMigrationOps(data, [{ op: 'remove', path }], undefined, 'present') !== null;

/**
 * THE per-document rule (pure; see THE RULE above): the major of `collection` a body last written
 * at `updatedAt` was written under, or why it is left unstamped.
 */
export function createStampInference(args: {
  approved: readonly StampApproval[];
  collection: string;
}): (doc: { updatedAt: Date; data: Record<string, unknown> }) => StampDecision {
  const ordered = reviewOrder(args.approved);
  // Approval index → the collection's major there and its majors so far (undefined: not declared).
  const at = new Map<number, { major: number; majors: CollectionMajors } | undefined>();
  const majorAt = (i: number) => {
    if (!at.has(i)) {
      const head = ordered[i];
      const derivation = deriveCollectionMajors(
        manifestHistoryAsOf(ordered.slice(0, i + 1), { manifest: head.manifest, revision: null })
      );
      const major = currentCollectionMajors(derivation).get(args.collection);
      const majors = derivation.collections.get(args.collection);
      at.set(i, major === undefined || !majors ? undefined : { major, majors });
    }
    return at.get(i);
  };
  const reviewed = (r: StampApproval) => r.reviewedAt?.getTime() ?? 0;
  return ({ updatedAt, data }) => {
    const t = updatedAt.getTime();
    // LOW: the latest declaring approval reviewed at or before the write, else the first declaring.
    let low: number | undefined;
    for (let i = 0; i < ordered.length; i++) {
      if (reviewed(ordered[i]) <= t && majorAt(i)) low = i;
    }
    if (low === undefined) {
      low = ordered.findIndex((_, i) => majorAt(i) !== undefined);
      if (low < 0) return { skip: 'no_major' satisfies StampSkipCode };
    }
    const lowMajor = (majorAt(low) as { major: number }).major;
    // The other candidates: approvals in flight at the write, highest first.
    const candidates = ordered
      .map((r, i) => ({ r, i, m: majorAt(i) }))
      .filter(
        ({ r, m }) =>
          m !== undefined &&
          m.major > lowMajor &&
          reviewed(r) > t &&
          r.createdAt !== null &&
          r.createdAt.getTime() <= t
      )
      .sort((a, b) => (b.m?.major ?? 0) - (a.m?.major ?? 0));
    for (const { m } of candidates) {
      if (!m) continue;
      const removes = m.majors.migrations
        .slice(lowMajor, m.major)
        .flatMap((steps) => steps ?? [])
        .filter((s) => s.op === 'remove')
        .some((s) => holds(data, (s as { path: string }).path));
      const schema = m.majors.majors[m.major - 1];
      if (removes && (schema === undefined || firstSchemaFailure(schema, data) === null)) {
        return { major: m.major };
      }
    }
    return { major: lowMajor };
  };
}

/** The inference for one collection of an app, over its history read from the primary. */
export async function loadStampInference(
  appBlockId: string,
  collection: string
): Promise<ReturnType<typeof createStampInference>> {
  return createStampInference({
    approved: (await readStampHistory(appBlockId)) ?? [],
    collection,
  });
}

// ---------------------------------------------------------------------------------------------
// The run table.

export const STAMP_BACKFILL_STATUSES = [
  'pending',
  'running',
  'completed',
  'completed_with_skips',
  'failed',
] as const;
export type StampBackfillStatus = (typeof STAMP_BACKFILL_STATUSES)[number];

export type StampBackfillRun = {
  appBlockId: string;
  collection: string;
  status: StampBackfillStatus;
  cursor: MigrationCursor | null;
  scanned: number;
  stamped: number;
  skipped: number;
  raced: number;
  failures: { scopeUid: number; key: string; code: string }[];
  lastError: string | null;
  attempts: number;
  claimToken: string | null;
};

/** A save by a runner whose claim was taken over (its heartbeat went stale). */
export class StampBackfillClaimLost extends Error {
  constructor(run: Pick<StampBackfillRun, 'appBlockId' | 'collection'>) {
    super(
      `stamp backfill run ${run.appBlockId}/${run.collection} was re-claimed by another runner`
    );
    this.name = 'StampBackfillClaimLost';
  }
}

type RawClient = {
  $queryRaw: (query: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
};
const raw = () => dbWrite as unknown as RawClient;
/** Inlined (`Prisma.raw`): `make_interval` has only int4 overloads, and a bound number is int8. */
const STALE_INTERVAL = Prisma.raw(`make_interval(mins => ${STORAGE_RUN_STALE_MINUTES})`);

function log(type: 'info' | 'error', fields: Record<string, unknown>): void {
  logToAxiom({ name: 'app-storage-stamp-backfill', type, ...fields }, 'app-blocks');
}

/** Whether the backfill runs for an app: `app-blocks-storage-stamp-backfill`, fail-closed. */
export async function isStampBackfillOn(appBlockId: string): Promise<boolean> {
  return (await readAppFlag('APP_BLOCKS_STORAGE_STAMP_BACKFILL', appBlockId)) === true;
}

function toRun(r: Record<string, unknown>): StampBackfillRun {
  return {
    appBlockId: r.app_block_id as string,
    collection: r.collection as string,
    status: r.status as StampBackfillStatus,
    cursor: (r.cursor as MigrationCursor | null) ?? null,
    scanned: Number(r.scanned),
    stamped: Number(r.stamped),
    skipped: Number(r.skipped),
    raced: Number(r.raced ?? 0),
    failures: (r.failures as StampBackfillRun['failures']) ?? [],
    lastError: (r.last_error as string | null) ?? null,
    attempts: Number(r.attempts ?? 0),
    claimToken: (r.claim_token as string | null) ?? null,
  };
}

/**
 * Open a sweep for each collection given: a new row, or a FINISHED one (`completed`,
 * `completed_with_skips`) reset to a fresh `pending` sweep. An open or `failed` row is left as it
 * is. Returns how many rows it opened.
 */
export async function reserveStampBackfillRuns(
  appBlockId: string,
  collections: readonly string[]
): Promise<number> {
  if (collections.length === 0) return 0;
  const rows = (await raw().$queryRaw`
    INSERT INTO "app_storage_stamp_backfill_runs" ("app_block_id", "collection")
    SELECT ${appBlockId}, c FROM unnest(${[...collections]}::text[]) AS c
    ON CONFLICT ("app_block_id", "collection") DO UPDATE
    SET "status" = 'pending', "cursor" = NULL, "scanned" = 0, "stamped" = 0, "skipped" = 0,
        "raced" = 0, "failures" = '[]'::jsonb, "last_error" = NULL, "attempts" = 0,
        "claim_token" = NULL, "heartbeat_at" = NULL, "finished_at" = NULL
    WHERE "app_storage_stamp_backfill_runs"."status" IN ('completed', 'completed_with_skips')
    RETURNING 1
  `) as unknown[];
  return rows.length;
}

// ---------------------------------------------------------------------------------------------
// The serve-time approve guard.

/** The refusal when a serve-time app's migrated collection still holds unstamped documents. */
export function unstampedRefusal(collections: readonly string[]): string {
  return `App Storage cannot migrate this version yet: a stamp sweep is pending for storage.collections.${collections.join(
    ', storage.collections.'
  )}; approve again once it completes. Nothing was changed.`;
}

/** The refusal when whether unstamped documents remain could not be read. */
export const UNSTAMPED_UNREADABLE_REFUSAL =
  'App Storage could not check the stored documents this version migrates (the check could not be read). Nothing was changed; approve again in a minute.';

/**
 * THE serve-time approve guard (HQ f_a32919dc67ae): a serve-time app's version whose plan migrates
 * a collection (rename, default, remove, erase) is refused while that collection still holds a
 * production document with no stamp: served reads carry a body only from its stamp, so it would
 * skip this version's steps for good. The refusal opens a sweep for those collections (run once the
 * app's backfill flag is on). Fail-closed: a count that cannot be read refuses too.
 */
export async function assertServeTimeStamped(args: {
  appBlockId: string;
  collections: readonly string[];
  hasUnstamped?: (appBlockId: string, collection: string) => Promise<boolean>;
  reserve?: (appBlockId: string, collections: readonly string[]) => Promise<unknown>;
}): Promise<void> {
  if (args.collections.length === 0) return;
  const hasUnstamped =
    args.hasUnstamped ??
    ((appBlockId: string, collection: string) =>
      getDocStoreMaintenance().hasUnstampedDocuments(appBlockId, collection));
  const unstamped: string[] = [];
  for (const collection of [...args.collections].sort()) {
    let has: boolean;
    try {
      has = await hasUnstamped(args.appBlockId, collection);
    } catch {
      throw new Error(UNSTAMPED_UNREADABLE_REFUSAL);
    }
    if (has) unstamped.push(collection);
  }
  if (unstamped.length === 0) return;
  try {
    await (args.reserve ?? reserveStampBackfillRuns)(args.appBlockId, unstamped);
  } catch (err) {
    // The table may be missing; the standing sweep opens the same rows once it exists.
    log('error', {
      appBlockId: args.appBlockId,
      message: `could not open the stamp sweep: ${
        err instanceof Error ? err.message : String(err)
      }`,
    });
  }
  throw new Error(unstampedRefusal(unstamped));
}

// ---------------------------------------------------------------------------------------------
// The run.

async function claim(appBlockId: string, collection: string): Promise<StampBackfillRun | null> {
  const token = randomUUID();
  const rows = (await raw().$queryRaw`
    UPDATE "app_storage_stamp_backfill_runs"
    SET "status" = 'running',
        "claim_token" = ${token},
        "attempts" = CASE WHEN "status" = 'running' THEN "attempts" + 1 ELSE "attempts" END,
        "started_at" = COALESCE("started_at", CURRENT_TIMESTAMP),
        "heartbeat_at" = CURRENT_TIMESTAMP
    WHERE "app_block_id" = ${appBlockId} AND "collection" = ${collection}
      AND "attempts" < ${STORAGE_RUN_MAX_ATTEMPTS}::int
      AND ("status" = 'pending'
        OR ("status" = 'running' AND "heartbeat_at" < CURRENT_TIMESTAMP - ${STALE_INTERVAL}))
    RETURNING *
  `) as Record<string, unknown>[];
  return rows[0] ? toRun(rows[0]) : null;
}

/** Persist the run, only while this runner still holds the claim. */
async function save(run: StampBackfillRun, done: boolean): Promise<void> {
  const rows = (await raw().$queryRaw`
    UPDATE "app_storage_stamp_backfill_runs"
    SET "status" = ${run.status},
        "cursor" = ${run.cursor === null ? null : JSON.stringify(run.cursor)}::jsonb,
        "scanned" = ${run.scanned}::int,
        "stamped" = ${run.stamped}::int,
        "skipped" = ${run.skipped}::int,
        "raced" = ${run.raced}::int,
        "failures" = ${JSON.stringify(run.failures)}::jsonb,
        "last_error" = ${run.lastError},
        "attempts" = ${run.attempts}::int,
        "heartbeat_at" = CURRENT_TIMESTAMP,
        "finished_at" = CASE WHEN ${done}::boolean THEN CURRENT_TIMESTAMP ELSE NULL END
    WHERE "app_block_id" = ${run.appBlockId} AND "collection" = ${run.collection}
      AND "claim_token" = ${run.claimToken}
    RETURNING 1
  `) as unknown[];
  if (rows.length === 0) throw new StampBackfillClaimLost(run);
}

/**
 * Advance one claimed run for at most `maxPages` pages, persisting after each. The flag is read
 * before every page: off or unreadable leaves the run `pending` where it stopped. The approved
 * history is read once per call, from the primary. A transient store state leaves it `pending`
 * without an attempt; any other failure counts one, and the cap leaves it `failed`.
 */
export async function advanceStampBackfillRun(
  run: StampBackfillRun,
  deps: {
    persist: (run: StampBackfillRun, done: boolean) => Promise<void>;
    store?: Pick<DocStoreMaintenance, 'stampUnstampedDocuments'>;
    isOn?: (appBlockId: string) => Promise<boolean>;
    readApproved?: (appBlockId: string) => Promise<StampApproval[]>;
    maxPages?: number;
    pageSize?: number;
  }
): Promise<StampBackfillRun> {
  const store = deps.store ?? getDocStoreMaintenance();
  const isOn = deps.isOn ?? isStampBackfillOn;
  const state: StampBackfillRun = { ...run, status: 'running' };
  const finish = async (status: StampBackfillStatus, lastError: string | null, done: boolean) => {
    state.status = status;
    state.lastError = lastError;
    await deps.persist(state, done);
    return state;
  };
  let decide: ReturnType<typeof createStampInference> | undefined;
  for (let page = 0; page < (deps.maxPages ?? STORAGE_RUN_MAX_PAGES); page++) {
    if (!(await isOn(state.appBlockId))) {
      return finish(
        'pending',
        'paused: app-blocks-storage-stamp-backfill is off or unreadable',
        false
      );
    }
    let result;
    try {
      decide ??= createStampInference({
        approved: (await (deps.readApproved ?? readStampHistory)(state.appBlockId)) ?? [],
        collection: state.collection,
      });
      const inferred = decide;
      result = await store.stampUnstampedDocuments(
        state.appBlockId,
        state.collection,
        (doc) => inferred(doc),
        { after: state.cursor, limit: deps.pageSize ?? STORAGE_RUN_PAGE }
      );
    } catch (err) {
      const message = err instanceof Error ? err.message.slice(0, 500) : String(err);
      const transient = TRANSIENT_STORE_CODES.find((code) => isDocStoreError(err, code));
      if (transient || err instanceof DocStoreMigrationPendingError) {
        return finish('pending', transient ? `${transient}: ${message}` : message, false);
      }
      state.attempts += 1;
      const exhausted = state.attempts >= STORAGE_RUN_MAX_ATTEMPTS;
      return finish(
        exhausted ? 'failed' : 'pending',
        exhausted ? `gave up after ${state.attempts} failed attempts: ${message}` : message,
        exhausted
      );
    }
    state.scanned += result.scanned;
    state.stamped += result.stamped;
    state.skipped += result.skipped;
    state.raced += result.raced;
    state.failures = [...state.failures, ...result.failures].slice(0, FAILURE_SAMPLES_KEPT);
    state.cursor = result.next;
    state.attempts = 0;
    if (result.next === null) {
      return finish(state.skipped > 0 ? 'completed_with_skips' : 'completed', null, true);
    }
    await deps.persist(state, false);
  }
  return finish('pending', null, false);
}

/** The collections an app's enforced manifest declares (whose documents can be served). */
function declaredCollections(manifest: unknown): string[] {
  return [...parseManifestStorage(manifest, APP_STORAGE_ALL_FEATURES_ON).collections.keys()];
}

/**
 * The job's sweep. Every approved app with the flag on gets a sweep opened for each declared
 * collection that holds an unstamped document (a finished row reopened). Then the open rows are
 * claimed, least recently touched first, and advanced; a row whose app has the flag off is touched
 * (pending, fresh heartbeat) and left, so it rotates behind the others. A missing table is nothing
 * to do.
 */
export async function resumeStampBackfillRuns(
  opts: {
    limit?: number;
    checkIfCanceled?: () => void;
    isOn?: (appBlockId: string) => Promise<boolean>;
    store?: Pick<DocStoreMaintenance, 'stampUnstampedDocuments'>;
    hasUnstamped?: (appBlockId: string, collection: string) => Promise<boolean>;
    readApproved?: (appBlockId: string) => Promise<StampApproval[]>;
  } = {}
): Promise<{ reserved: number; advanced: number; paused: number; tableMissing: boolean }> {
  const isOn = opts.isOn ?? isStampBackfillOn;
  const hasUnstamped =
    opts.hasUnstamped ??
    ((appBlockId: string, collection: string) =>
      getDocStoreMaintenance().hasUnstampedDocuments(appBlockId, collection));
  let reserved = 0;
  let rows: Record<string, unknown>[];
  try {
    const apps = await dbRead.appBlock.findMany({
      where: { status: 'approved' },
      select: { id: true, manifest: true },
    });
    for (const app of apps) {
      opts.checkIfCanceled?.();
      if (!(await isOn(app.id))) continue;
      const open: string[] = [];
      for (const collection of declaredCollections(app.manifest)) {
        if (await hasUnstamped(app.id, collection)) open.push(collection);
      }
      reserved += await reserveStampBackfillRuns(app.id, open);
    }
    rows = (await raw().$queryRaw`
      SELECT "app_block_id", "collection" FROM "app_storage_stamp_backfill_runs"
      WHERE "attempts" < ${STORAGE_RUN_MAX_ATTEMPTS}::int
        AND ("status" = 'pending'
          OR ("status" = 'running' AND "heartbeat_at" < CURRENT_TIMESTAMP - ${STALE_INTERVAL}))
      ORDER BY "heartbeat_at" NULLS FIRST, "created_at"
      LIMIT ${opts.limit ?? STAMP_BACKFILL_JOB_BATCH}::int
    `) as Record<string, unknown>[];
  } catch (err) {
    if (isMissingTableError(err)) {
      return { reserved: 0, advanced: 0, paused: 0, tableMissing: true };
    }
    throw err;
  }
  let advanced = 0;
  let paused = 0;
  for (const r of rows) {
    opts.checkIfCanceled?.();
    const appBlockId = r.app_block_id as string;
    const collection = r.collection as string;
    try {
      if (!(await isOn(appBlockId))) {
        // Touched, so the oldest-first read rotates it behind other apps' rows.
        await raw().$queryRaw`
          UPDATE "app_storage_stamp_backfill_runs"
          SET "status" = 'pending',
              "claim_token" = CASE WHEN "status" = 'running' THEN NULL ELSE "claim_token" END,
              "heartbeat_at" = CURRENT_TIMESTAMP
          WHERE "app_block_id" = ${appBlockId} AND "collection" = ${collection}
            AND ("status" = 'pending'
              OR ("status" = 'running' AND "heartbeat_at" < CURRENT_TIMESTAMP - ${STALE_INTERVAL}))
          RETURNING 1
        `;
        paused += 1;
        continue;
      }
      const run = await claim(appBlockId, collection);
      if (!run) continue;
      const left = await advanceStampBackfillRun(run, {
        persist: save,
        store: opts.store,
        isOn,
        readApproved: opts.readApproved,
      });
      advanced += 1;
      log('info', {
        appBlockId,
        collection,
        status: left.status,
        payload: {
          scanned: left.scanned,
          stamped: left.stamped,
          skipped: left.skipped,
          raced: left.raced,
          failures: left.failures,
          lastError: left.lastError,
        },
      });
    } catch (err) {
      log(err instanceof StampBackfillClaimLost ? 'info' : 'error', {
        appBlockId,
        collection,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { reserved, advanced, paused, tableMissing: false };
}
