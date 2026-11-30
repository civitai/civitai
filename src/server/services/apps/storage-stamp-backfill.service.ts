// App Storage STAMP BACKFILL: stamp each production document that has no `schema_major` (written
// before writes stamped, or by a write that could not resolve its major) with the major its body was
// written under, inferred from the time of its last write. The serve-time reader
// (`storage-serve-time.ts`) serves an unstamped body as stored, so an app's documents must carry
// stamps before `app-blocks-storage-serve-time` goes on for it.
//
// THE RULE ({@link createStampInference}): the major is the collection's current major in the app's
// approved history as of the document's `updated_at` (`manifestHistoryAsOf`, the stamps' own
// derivation, over the history read from the primary): the latest approval reviewed at or before
// the write. Left NULL, and sampled:
//   - `approval_window`: written within {@link STAMP_BACKFILL_WINDOW_MINUTES} before an approval's
//     `reviewedAt`. Approve makes its manifest the enforced one (`approveRequest`'s `app_blocks`
//     write) before `finaliseOnsiteApprove` stamps `reviewedAt`; between them run the listing and
//     storage setup, the bundle read, the screenshot checks and the Forgejo commit (bounded at 120 s
//     by default, its metadata calls at 15 s each). A write in that gap is under the NEW major but
//     reads as the old one. 15 minutes is about five times the slowest bounded path.
//   - `no_major`: no approval at or before the write, or the collection not declared there.
// A NULL is what the reader already serves as stored, so a skip never serves worse than today.
//
// GATED by its own per-app flag `app-blocks-storage-stamp-backfill`, read fail-closed (absent, off
// or unreadable: nothing runs), never by serve time: serve time may go on only once this has run.
// One row per (app, collection) in `app_storage_stamp_backfill_runs` (main database, MANUAL-APPLY
// `20271230120000_app_storage_stamp_backfill_runs`). While the table is missing the job does nothing.
// The `run-storage-stamp-backfill` job reserves a row for each collection the enforced manifest of
// a flagged app declares, then claims and advances open rows (token, heartbeat, stale re-claim,
// attempt cap), each page idempotent.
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
import { readApprovedHistory } from '~/server/services/apps/doc-store-schema-major';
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
import type { ApprovedManifest } from '~/server/services/apps/storage-schema-majors';
import {
  currentCollectionMajors,
  deriveCollectionMajors,
  manifestHistoryAsOf,
} from '~/server/services/apps/storage-schema-majors';
import { isMissingTableError } from '~/server/services/blocks/missing-table-error';
import {
  APP_STORAGE_ALL_FEATURES_ON,
  parseManifestStorage,
} from '~/shared/constants/block-storage.constants';

/** A document written this close before an approval is left unstamped (see the module doc). */
export const STAMP_BACKFILL_WINDOW_MINUTES = 15;
const WINDOW_MS = STAMP_BACKFILL_WINDOW_MINUTES * 60_000;
/** Runs the job advances per invocation at most. */
export const STAMP_BACKFILL_JOB_BATCH = 10;

export type StampSkipCode = 'approval_window' | 'no_major';

/** Approvals in review order: `reviewedAt` (a missing one first), then id (`manifestHistory`'s). */
function reviewOrder(approved: readonly ApprovedManifest[]): ApprovedManifest[] {
  return [...approved].sort((a, b) => {
    const at = (a.reviewedAt?.getTime() ?? 0) - (b.reviewedAt?.getTime() ?? 0);
    return at !== 0 ? at : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/**
 * THE per-document rule (pure): the major of `collection` a document last written at `updatedAt`
 * was written under, or why it is left unstamped. One derivation per distinct latest approval.
 */
export function createStampInference(args: {
  approved: readonly ApprovedManifest[];
  collection: string;
  windowMs?: number;
}): (updatedAt: Date) => StampDecision {
  const ordered = reviewOrder(args.approved);
  const windowMs = args.windowMs ?? WINDOW_MS;
  const majors = new Map<string, number | undefined>();
  return (updatedAt) => {
    const t = updatedAt.getTime();
    const close = ordered.some((r) => {
      const at = r.reviewedAt?.getTime();
      return at !== undefined && at > t && at - t <= windowMs;
    });
    if (close) return { skip: 'approval_window' satisfies StampSkipCode };
    let head: ApprovedManifest | undefined;
    for (const r of ordered) if ((r.reviewedAt?.getTime() ?? 0) <= t) head = r;
    if (!head) return { skip: 'no_major' satisfies StampSkipCode };
    if (!majors.has(head.id)) {
      const steps = manifestHistoryAsOf(args.approved, {
        manifest: head.manifest,
        revision: updatedAt.toISOString(),
      });
      majors.set(
        head.id,
        currentCollectionMajors(deriveCollectionMajors(steps)).get(args.collection)
      );
    }
    const major = majors.get(head.id);
    return major === undefined ? { skip: 'no_major' satisfies StampSkipCode } : { major };
  };
}

/** The refusal when a serve-time app's collection still holds unstamped documents. */
export function unstampedRefusal(collections: readonly string[]): string {
  return `App Storage cannot migrate this version yet: storage.collections.${collections.join(
    ', storage.collections.'
  )} still ${
    collections.length === 1 ? 'holds' : 'hold'
  } documents with no recorded schema version, which this version's migration would not reach. Nothing was changed; the platform is recording their versions, so approve again later.`;
}

/** The refusal when whether unstamped documents remain could not be read. */
export const UNSTAMPED_UNREADABLE_REFUSAL =
  'App Storage could not check the stored documents this version migrates (the check could not be read). Nothing was changed; approve again in a minute.';

/**
 * THE serve-time approve guard (HQ f_a32919dc67ae): a serve-time app's version whose plan migrates
 * a collection (rename, default, remove, erase) is refused while that collection still holds a
 * production document with no stamp. Served reads carry a body through the chain only from its
 * stamp, so an unstamped body would skip this version's steps for good. Fail-closed: a count that
 * cannot be read refuses too. Unstamped documents written later (a write that could not resolve its
 * major) are caught the same way, at the next version that migrates their collection.
 */
export async function assertServeTimeStamped(args: {
  appBlockId: string;
  collections: readonly string[];
  hasUnstamped?: (appBlockId: string, collection: string) => Promise<boolean>;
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
  if (unstamped.length > 0) throw new Error(unstampedRefusal(unstamped));
}

// ---------------------------------------------------------------------------------------------
// The run.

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

/** Record a run for each collection given, once (an existing row, open or finished, is kept). */
export async function reserveStampBackfillRuns(
  appBlockId: string,
  collections: readonly string[]
): Promise<void> {
  if (collections.length === 0) return;
  await raw().$queryRaw`
    INSERT INTO "app_storage_stamp_backfill_runs" ("app_block_id", "collection", "window_minutes")
    SELECT ${appBlockId}, c, ${STAMP_BACKFILL_WINDOW_MINUTES}::int
    FROM unnest(${[...collections]}::text[]) AS c
    ON CONFLICT ("app_block_id", "collection") DO NOTHING
    RETURNING 1
  `;
}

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
    readApproved?: (appBlockId: string) => Promise<ApprovedManifest[]>;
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
  let decide: ((updatedAt: Date) => StampDecision) | undefined;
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
        approved: (await (deps.readApproved ?? readApprovedHistory)(state.appBlockId)) ?? [],
        collection: state.collection,
      });
      const inferred = decide;
      result = await store.stampUnstampedDocuments(
        state.appBlockId,
        state.collection,
        (doc) => inferred(doc.updatedAt),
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
 * The job's sweep. First every approved app with the flag on gets a row for each collection its
 * enforced manifest declares (kept once recorded). Then the open runs are claimed, least recently
 * touched first, and advanced. A missing table is nothing to do.
 */
export async function resumeStampBackfillRuns(
  opts: {
    limit?: number;
    checkIfCanceled?: () => void;
    isOn?: (appBlockId: string) => Promise<boolean>;
    store?: Pick<DocStoreMaintenance, 'stampUnstampedDocuments'>;
    readApproved?: (appBlockId: string) => Promise<ApprovedManifest[]>;
  } = {}
): Promise<{ reserved: number; advanced: number; tableMissing: boolean }> {
  const isOn = opts.isOn ?? isStampBackfillOn;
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
      const collections = declaredCollections(app.manifest);
      await reserveStampBackfillRuns(app.id, collections);
      reserved += collections.length;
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
    if (isMissingTableError(err)) return { reserved: 0, advanced: 0, tableMissing: true };
    throw err;
  }
  let advanced = 0;
  for (const r of rows) {
    opts.checkIfCanceled?.();
    const appBlockId = r.app_block_id as string;
    const collection = r.collection as string;
    try {
      if (!(await isOn(appBlockId))) continue;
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
  return { reserved, advanced, tableMissing: false };
}
