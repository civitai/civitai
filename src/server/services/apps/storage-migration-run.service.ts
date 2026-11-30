// App Storage SCHEMA MIGRATIONS — the run. When a version whose manifest declares migration ops
// is approved, the ops that cover a breaking change of that transition (the PLAN, computed by
// `checkStorageMigrations` in `storage-schema-migrations.ts`) run over the app's existing
// production documents of each collection, in bounded pages, idempotently.
//
// WHEN: approve writes the new manifest onto `app_blocks` before anything else, and the store
// reads its collection schemas from there, so the new schema binds every write from that moment
// (not from when the new build is live). `approveRequest` therefore records the plan once the
// approval is durable and starts the run without waiting for it; the `run-storage-migrations`
// job resumes whatever a run did not finish (a restart, a timeout, the store unreachable).
//
// WHERE THE OUTCOME IS RECORDED: one row per (publish request, collection) in
// `app_storage_migration_runs` (main database, raw SQL only; MANUAL-APPLY migration
// `20261221120000_app_storage_migration_runs`): the ops, the status, the cursor, the counts
// scanned / migrated / unchanged / failed / still-invalid with a sample of failed keys, and the
// consecutive failed attempts (a deterministic page failure, or a runner that died mid-page;
// transient store errors do not count). A run whose attempts reach
// {@link STORAGE_MIGRATION_MAX_ATTEMPTS} is `failed` and no longer picked.
//
// FAIL-CLOSED AT APPROVE ({@link reserveStorageMigrationRuns}, on every approve of an existing app,
// under a per-app lock): refused while an earlier run of the app is still pending or running on a
// collection the new version touches (plans a migration for, or declares differently) — so a run is
// never left half-done — and, for a version with a plan, while the runs table is missing. An approve
// that leaves the run's collection alone goes through, and the run continues against the newer
// approval (`loadTarget` supersedes a run only when a later approval changed its collection). The
// plan is reserved in the same locked transaction.
//
// OPERATOR HOLD ({@link isStorageMigrationHeld}): the Flipt flag `app-blocks-storage-migration-hold`,
// evaluated per app. While it is on for an app, neither the start at approve nor the job claims the
// app's runs: a reserved run stays `pending`, so it keeps counting as open for the approve gate (an
// approve touching its collection is refused, saying the run is held), it gains no attempt and the
// cap cleanup leaves it alone; a held run left `running` by a dead runner goes back to `pending`. Turning the flag off lets the job's next run take it. Absent, off or unreachable: nothing
// is held here, but a page that would apply data ops reads it again fail-closed
// ({@link decideRunPage}). It exists to keep stored originals from being overwritten in place
// while serve-time migrations roll out; a serve-time app's runs never overwrite, so it does not
// park them.
//
// FORKS need nothing here: a fork writes its parent's collections in the PARENT's app, under the
// parent's schema, so the parent's run migrates the fork's documents too.
//
// REINDEX RUNS (flag `app-blocks-storage-index-backfill`, per app; off = nothing planned, no index
// building). Index rows are written only by a write of their document, so an index a later
// version adds has no rows for older documents. An approve plans a `reindex` op for the
// collection ({@link planIndexRebuilds}), stored in the run's `ops` (merged with its migration
// ops; {@link toRun} splits it out, so `applyMigrationOps` never sees it): `migrateDocuments` then
// re-derives every document's index rows. Same row, paging, claim, resume, hold and approve gate
// as a migration, except the first claim waits {@link REINDEX_START_DELAY_MINUTES} (replica lag).
// Until a run of the collection completes ({@link reindexState}), its indexes are building and a
// list on one answers `409 index_building`.
//
// 🔴 ROLLOUT: code from before reindex runs reads the op as a `remove` and fails every document.
// Turn the flag on only after every pod runs this code; never roll back past it while a reindex
// run is open.

import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { dbWrite } from '~/server/db/client';
import { logToAxiom } from '~/server/logging/client';
import type { DocStoreMaintenance, MigrationCursor } from '~/server/services/apps/doc-store';
import {
  FAILURE_SAMPLES_KEPT,
  isAppFlagOn,
  readAppFlag,
  STORAGE_RUN_MAX_ATTEMPTS,
  STORAGE_RUN_MAX_PAGES,
  STORAGE_RUN_PAGE,
  STORAGE_RUN_STALE_MINUTES,
  TRANSIENT_STORE_CODES,
} from '~/server/services/apps/storage-run-shared';
import { getDocStoreMaintenance } from '~/server/services/apps/doc-store-maintenance.instance';
import type { EnforcedManifest } from '~/server/services/apps/doc-store-schema-major';
import {
  enforcedManifestOf,
  collectionMajors,
  resolveSchemaMajor,
} from '~/server/services/apps/doc-store-schema-major';
import type { DocCollection, DocServe } from '~/server/services/apps/doc-store.types';
import {
  isServeTimeOn,
  readServeTime,
  serveAtCurrentMajor,
} from '~/server/services/apps/storage-serve-time';
import { currentCollectionMajors } from '~/server/services/apps/storage-schema-majors';
import { isDocStoreError } from '~/server/services/apps/doc-store.types';
import type { MigrationMutationOp } from '~/server/services/apps/storage-schema-migrations';
import {
  applyMigrationOps,
  collectionStorageKey,
} from '~/server/services/apps/storage-schema-migrations';
import {
  APP_STORAGE_ALL_FEATURES_ON,
  jsonPointerSegments,
  parseManifestStorage,
} from '~/shared/constants/block-storage.constants';

/** Documents per page (one `migrateDocuments` call). */
export const STORAGE_MIGRATION_PAGE = STORAGE_RUN_PAGE;
/** Pages one invocation runs at most before it hands the rest to the next job run. */
export const STORAGE_MIGRATION_MAX_PAGES = STORAGE_RUN_MAX_PAGES;
/** A `running` row whose heartbeat is older than this is taken to be abandoned and re-claimed. */
export const STORAGE_MIGRATION_STALE_MINUTES = STORAGE_RUN_STALE_MINUTES;
/**
 * The staleness bound as SQL, inlined (`Prisma.raw`): `make_interval` has only int4 overloads and
 * Prisma binds a number as int8, so a bound `${n}` fails every call.
 */
const STALE_INTERVAL = Prisma.raw(`make_interval(mins => ${STORAGE_MIGRATION_STALE_MINUTES})`);
/**
 * How long after it is reserved a run carrying a reindex op waits before it is first claimed: a
 * bound on replica lag. The store resolves a request's collection declarations from the read
 * replica (`doc-store-access.ts`), and every write re-derives its document's index rows from the
 * declaration it resolved; a write still served the declaration from before the approve would
 * drop the rows of the added index. Once the replica has the new manifest no write does that, so
 * a run that starts after the bound passes over every document whose last write could have.
 * While it waits the run is pending, so its indexes read as building.
 */
export const REINDEX_START_DELAY_MINUTES = 5;
/**
 * SQL: the row is claimable now as far as the start delay goes (inlined like `STALE_INTERVAL`).
 * A run without a reindex op is never delayed.
 */
const REINDEX_DELAY_PASSED = Prisma.raw(
  `NOT ("ops" @> '[{"op":"reindex"}]'::jsonb AND "created_at" > CURRENT_TIMESTAMP - make_interval(mins => ${REINDEX_START_DELAY_MINUTES}))`
);
/** Consecutive failed attempts after which a run is `failed` and the job stops picking it. */
export const STORAGE_MIGRATION_MAX_ATTEMPTS = STORAGE_RUN_MAX_ATTEMPTS;
/** Approved manifests read for a re-declared collection's baseline (newest first). */
export const STORAGE_MIGRATION_HISTORY = 50;

/**
 * The reindex op a run's `ops` carries beside its migration ops: rebuild every document's index
 * rows under the collection's declared indexes. `build`: the indexes that are not served until the
 * run completes (added or re-typed); a removed index is in none, it is simply undeclared.
 */
export type ReindexOp = { op: 'reindex'; build: string[] };
/** What one run row's `ops` holds. */
export type StorageRunOp = MigrationMutationOp | ReindexOp;

function isReindexOp(op: unknown): op is ReindexOp {
  return (
    typeof op === 'object' &&
    op !== null &&
    (op as { op?: unknown }).op === 'reindex' &&
    Array.isArray((op as { build?: unknown }).build)
  );
}

/**
 * The rows an approve records: each collection's migration ops, with its reindex op appended when
 * it has one. A collection with only a reindex gets a row of its own.
 */
export function mergeRunPlans(
  plans: ReadonlyMap<string, readonly MigrationMutationOp[]>,
  reindex?: ReadonlyMap<string, ReindexOp>
): Map<string, StorageRunOp[]> {
  const out = new Map<string, StorageRunOp[]>();
  for (const [c, ops] of plans) out.set(c, [...ops]);
  for (const [c, op] of reindex ?? []) out.set(c, [...(out.get(c) ?? []), op]);
  return out;
}

/** {@link mergeRunPlans} as the INSERT binds it: the collections and each one's ops as JSON. */
function runRows(
  plans: ReadonlyMap<string, readonly MigrationMutationOp[]>,
  reindex?: ReadonlyMap<string, ReindexOp>
) {
  const rows = mergeRunPlans(plans, reindex);
  const collections = [...rows.keys()];
  return { rows, collections, ops: collections.map((c) => JSON.stringify(rows.get(c))) };
}

export const STORAGE_MIGRATION_STATUSES = [
  'pending',
  'running',
  'completed',
  'completed_with_failures',
  'failed',
  'superseded',
] as const;
export type StorageMigrationStatus = (typeof STORAGE_MIGRATION_STATUSES)[number];

export type StorageMigrationRun = {
  publishRequestId: string;
  collection: string;
  appBlockId: string;
  /** The migration ops (never the reindex op, which is `reindex`). */
  ops: MigrationMutationOp[];
  /** The run's reindex op, or null for a run that migrates bodies only. */
  reindex: ReindexOp | null;
  status: StorageMigrationStatus;
  cursor: MigrationCursor | null;
  scanned: number;
  migrated: number;
  unchanged: number;
  failed: number;
  invalid: number;
  failures: { scopeUid: number; key: string; code: string }[];
  lastError: string | null;
  /** Consecutive attempts that ended in an error (reset by a page that completes). */
  attempts: number;
  /** The token of the claim this runner holds; a save under another token is refused. */
  claimToken: string | null;
};

/** A save by a runner whose claim was taken over (its heartbeat went stale). */
export class StorageMigrationClaimLost extends Error {
  constructor(run: Pick<StorageMigrationRun, 'publishRequestId' | 'collection'>) {
    super(
      `storage migration run ${run.publishRequestId}/${run.collection} was re-claimed by another runner`
    );
    this.name = 'StorageMigrationClaimLost';
  }
}

type RawClient = {
  $queryRaw: (query: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
  $executeRaw: (query: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
  $executeRawUnsafe: (query: string) => Promise<unknown>;
};
const raw = () => dbWrite as unknown as RawClient;

/** The hand-applied runs table is absent. `app-access.service` is loaded lazily, as elsewhere. */
async function isRunsTableMissing(err: unknown): Promise<boolean> {
  const { isMissingTableError } = await import('~/server/services/blocks/app-access.service');
  return isMissingTableError(err);
}

function log(type: 'info' | 'error', fields: Record<string, unknown>): void {
  logToAxiom({ name: 'app-storage-migration-run', type, ...fields }, 'app-blocks');
}

function toRun(r: Record<string, unknown>): StorageMigrationRun {
  const all = Array.isArray(r.ops) ? (r.ops as unknown[]) : [];
  return {
    publishRequestId: r.publish_request_id as string,
    collection: r.collection as string,
    appBlockId: r.app_block_id as string,
    ops: all.filter((op) => !isReindexOp(op)) as MigrationMutationOp[],
    reindex: (all.find(isReindexOp) as ReindexOp | undefined) ?? null,
    status: r.status as StorageMigrationStatus,
    cursor: (r.cursor as MigrationCursor | null) ?? null,
    scanned: Number(r.scanned),
    migrated: Number(r.migrated),
    unchanged: Number(r.unchanged),
    failed: Number(r.failed),
    invalid: Number(r.invalid),
    failures: (r.failures as StorageMigrationRun['failures']) ?? [],
    lastError: (r.last_error as string | null) ?? null,
    attempts: Number(r.attempts ?? 0),
    claimToken: (r.claim_token as string | null) ?? null,
  };
}

/**
 * Record one `pending` run per planned collection, in ONE statement: all of them or none.
 * Idempotent (a re-approve of the same request records nothing new). Returns `table_missing`
 * when the hand-applied migration has not run.
 */
export async function recordStorageMigrationRuns(args: {
  publishRequestId: string;
  appBlockId: string;
  plans: ReadonlyMap<string, readonly MigrationMutationOp[]>;
  reindex?: ReadonlyMap<string, ReindexOp>;
}): Promise<'recorded' | 'table_missing'> {
  const { collections, ops } = runRows(args.plans, args.reindex);
  try {
    await raw().$queryRaw`
      INSERT INTO "app_storage_migration_runs"
        ("publish_request_id", "collection", "app_block_id", "ops")
      SELECT ${args.publishRequestId}, p.collection, ${args.appBlockId}, p.ops::jsonb
      FROM unnest(${collections}::text[], ${ops}::text[]) AS p(collection, ops)
      ON CONFLICT ("publish_request_id", "collection") DO NOTHING
      RETURNING 1
    `;
    return 'recorded';
  } catch (err) {
    if (await isRunsTableMissing(err)) return 'table_missing';
    throw err;
  }
}

/** The advisory-lock class of the per-app approve gate ({@link reserveStorageMigrationRuns}). */
const RESERVE_LOCK_CLASS = 0x41534d01;

const TABLE_MISSING_REFUSAL =
  'Cannot approve: this version migrates stored App Storage documents, but the app_storage_migration_runs table does not exist yet. Apply migration 20261221120000_app_storage_migration_runs first, then approve again.';

/**
 * How long the approve gate waits for another approve of the same app to release the per-app lock.
 * Compiled into the statement (`SET` has no parameter form), like `free-placement.service.ts`.
 */
const RESERVE_LOCK_TIMEOUT = '5s';

/** An open run (another request's) that an approve would leave half-done. */
export type BlockingStorageMigrationRun = {
  publishRequestId: string;
  collection: string;
  status: string;
  lastError: string | null;
  /** The app's runs are held by the operator flag ({@link isStorageMigrationHeld}). */
  held?: boolean;
};

/**
 * THE per-collection rule of the approve gate: whether approving `manifest` (with `plans`) would
 * touch the storage of `run`'s collection — it plans a migration for it, or declares the
 * collection's storage ({@link collectionStorageKey}) differently from the approved manifest the
 * open run targets. An approve that leaves the collection untouched neither waits for the run nor
 * supersedes it (`loadTarget` applies the same key).
 */
export function approveTouchesOpenRun(args: {
  collection: string;
  manifest: unknown;
  plans: ReadonlyMap<string, unknown>;
  runManifest: unknown;
}): boolean {
  return (
    args.plans.has(args.collection) ||
    collectionStorageKey(args.manifest, args.collection) !==
      collectionStorageKey(args.runManifest, args.collection)
  );
}

/** The moderator's refusal for an approve blocked by an open run. */
export function openRunRefusal(run: BlockingStorageMigrationRun): string {
  const which = `publish request ${run.publishRequestId}, collection ${run.collection}`;
  if (run.held) {
    return `Cannot approve: this version changes the storage of collection ${run.collection}, and an earlier storage migration of that collection (${which}) is held by an operator switch and does not run while held. Approve again once an operator has released the hold and the migration has finished.`;
  }
  if (run.lastError?.startsWith('storage_disabled:')) {
    return `Cannot approve: this version changes the storage of collection ${run.collection}, and an earlier storage migration of that collection (${which}) is waiting because app storage is turned off. It resumes by itself once storage is turned back on; approve again after it has finished.`;
  }
  return `Cannot approve: this version changes the storage of collection ${run.collection}, and an earlier storage migration of that collection is still ${run.status} (${which}); approving now would leave it half-done. Approve again once it has finished.`;
}

/** The retryable refusal when another approve of the same app holds the gate's lock. */
export const RESERVE_LOCK_BUSY_REFUSAL =
  'Cannot approve right now: another approve of this app is in progress. Try again in a moment.';

/**
 * THE approve gate, run on every approve of an existing app, after every other refusal and before
 * anything is written. Under a per-app advisory lock (so two concurrent approves of one app are
 * serialised; bounded by {@link RESERVE_LOCK_TIMEOUT}, a retryable refusal on timeout), it refuses —
 * with a message for the moderator — when a run of another publish request is still pending or
 * running on a collection this approve touches ({@link approveTouchesOpenRun}); an open run on a
 * collection it leaves alone does not block it. Otherwise it RESERVES this request's plan: its run
 * rows are inserted `pending` in the same transaction, so a concurrent approve sees them. A reserved
 * run whose request is not approved yet is left alone by the runner (`loadTarget`); reject and
 * withdraw close it ({@link closeStorageMigrationRunsForRequest}).
 *
 * Without the runs table: a version with a plan is refused (nothing could record or resume it); a
 * version without one passes (no run can be open).
 */
export async function reserveStorageMigrationRuns(args: {
  appBlockId: string;
  publishRequestId: string;
  manifest: unknown;
  plans: ReadonlyMap<string, readonly MigrationMutationOp[]>;
  /** The reindex runs ({@link planIndexRebuilds}): planned like migrations, gated alike. */
  reindex?: ReadonlyMap<string, ReindexOp>;
}): Promise<void> {
  const { rows, collections, ops } = runRows(args.plans, args.reindex);
  let blocking: BlockingStorageMigrationRun | undefined;
  try {
    blocking = await dbWrite.$transaction(async (tx) => {
      const t = tx as unknown as RawClient;
      await t.$executeRawUnsafe(`SET LOCAL lock_timeout = '${RESERVE_LOCK_TIMEOUT}'`);
      await t.$executeRaw`SELECT pg_advisory_xact_lock(${RESERVE_LOCK_CLASS}::int, hashtext(${args.appBlockId}))`;
      const open = (await t.$queryRaw`
        SELECT r."publish_request_id", r."collection", r."status", r."last_error", p."manifest"
        FROM "app_storage_migration_runs" r
        JOIN "app_block_publish_requests" p ON p."id" = r."publish_request_id"
        WHERE r."app_block_id" = ${args.appBlockId}
          AND r."publish_request_id" <> ${args.publishRequestId}
          AND r."status" IN ('pending', 'running')
        ORDER BY r."created_at"
      `) as Record<string, unknown>[];
      const hit = open.find((r) =>
        approveTouchesOpenRun({
          collection: r.collection as string,
          manifest: args.manifest,
          plans: rows,
          runManifest: r.manifest,
        })
      );
      if (hit) {
        return {
          publishRequestId: hit.publish_request_id as string,
          collection: hit.collection as string,
          status: hit.status as string,
          lastError: (hit.last_error as string | null) ?? null,
        };
      }
      if (collections.length > 0) {
        await t.$queryRaw`
          INSERT INTO "app_storage_migration_runs"
            ("publish_request_id", "collection", "app_block_id", "ops")
          SELECT ${args.publishRequestId}, p.collection, ${args.appBlockId}, p.ops::jsonb
          FROM unnest(${collections}::text[], ${ops}::text[]) AS p(collection, ops)
          ON CONFLICT ("publish_request_id", "collection") DO NOTHING
          RETURNING 1
        `;
      }
      return undefined;
    });
  } catch (err) {
    if (await isRunsTableMissing(err)) {
      if (collections.length > 0) throw new Error(TABLE_MISSING_REFUSAL);
      return;
    }
    const { isPrismaLockTimeout } = await import('~/server/utils/errorHandling');
    if (isPrismaLockTimeout(err)) throw new Error(RESERVE_LOCK_BUSY_REFUSAL);
    throw err;
  }
  if (blocking) {
    // Read after the locked transaction: the hold is a Flipt read, kept out of the lock.
    throw new Error(
      openRunRefusal({ ...blocking, held: await isStorageMigrationHeld(args.appBlockId) })
    );
  }
}

/**
 * Close a decided-against request's runs (reject, withdraw): any of its rows still pending or
 * running become `superseded`, so they stop blocking the app's next approve at once rather than at
 * the job's next tick. Never rejects; a missing table is nothing to close.
 */
export async function closeStorageMigrationRunsForRequest(publishRequestId: string): Promise<void> {
  try {
    await raw().$queryRaw`
      UPDATE "app_storage_migration_runs"
      SET "status" = 'superseded', "finished_at" = CURRENT_TIMESTAMP,
          "last_error" = 'the publish request was not approved'
      WHERE "publish_request_id" = ${publishRequestId} AND "status" IN ('pending', 'running')
      RETURNING 1
    `;
  } catch (err) {
    if (await isRunsTableMissing(err)) return;
    log('error', {
      publishRequestId,
      message: `could not close the request's storage migration runs (the job closes them): ${
        err instanceof Error ? err.message : String(err)
      }`,
    });
  }
}

/**
 * The storage-migration BASELINE for a submission: what the store enforces today
 * (`app_blocks.manifest`, read on the primary) and the app's earlier approved manifests, newest
 * first (for a re-declared collection). The newest approved request is expected to equal the
 * enforced manifest; when its storage differs, the enforced one wins and the divergence is logged.
 */
export async function loadStorageMigrationBaseline(args: {
  slug: string;
  excludePublishRequestId?: string;
  /**
   * At approve: the request's own manifest. If `app_blocks.manifest` already carries this storage,
   * an earlier attempt of THIS approve wrote it (step 3) and then failed, so the store's schema is
   * not the documents' schema: the baseline is the latest approved request instead.
   */
  selfManifest?: unknown;
}): Promise<{ prev: unknown | null; history: unknown[]; approved: unknown[] }> {
  const block = await dbWrite.appBlock.findFirst({
    where: { blockId: args.slug },
    select: { id: true, manifest: true },
  });
  if (!block) return { prev: null, history: [], approved: [] };
  // EVERY approval, uncapped: `keyedBy` is immutable against any version that ever declared a
  // collection (`checkStorageMigrations`). The schema diff reads the newest `history` only.
  const everApproved =
    (await dbWrite.appBlockPublishRequest.findMany({
      where: {
        slug: args.slug,
        status: 'approved',
        ...(args.excludePublishRequestId ? { NOT: { id: args.excludePublishRequestId } } : {}),
      },
      orderBy: { reviewedAt: 'desc' },
      select: { id: true, manifest: true },
    })) ?? [];
  const approved = everApproved.slice(0, STORAGE_MIGRATION_HISTORY);
  const allManifests = everApproved.map((r) => r.manifest);
  const storageOf = (m: unknown) =>
    JSON.stringify((m as { storage?: unknown } | null)?.storage ?? null);
  const latest = approved[0];
  if (
    args.selfManifest !== undefined &&
    block.manifest &&
    storageOf(block.manifest) === storageOf(args.selfManifest) &&
    storageOf(latest?.manifest) !== storageOf(args.selfManifest)
  ) {
    return {
      prev: latest?.manifest ?? null,
      history: approved.map((r) => r.manifest),
      approved: allManifests,
    };
  }
  if (block.manifest && latest && storageOf(latest.manifest) !== storageOf(block.manifest)) {
    log('error', {
      slug: args.slug,
      appBlockId: block.id,
      publishRequestId: latest.id,
      message:
        'the storage declared by app_blocks.manifest differs from the latest approved publish request; the schema migration check uses app_blocks.manifest (what the store enforces)',
    });
  }
  return {
    prev: block.manifest ?? latest?.manifest ?? null,
    history: approved.map((r) => r.manifest),
    approved: allManifests,
  };
}

/**
 * Take a run: pending, or running with a stale heartbeat, and under the attempt cap. The claim
 * token it writes is what every later save must match. Null when someone else holds it.
 */
async function claim(
  publishRequestId: string,
  collection: string
): Promise<StorageMigrationRun | null> {
  const token = randomUUID();
  const rows = (await raw().$queryRaw`
    UPDATE "app_storage_migration_runs"
    SET "status" = 'running',
        "claim_token" = ${token},
        -- Re-claiming a run whose heartbeat went stale means its runner died mid-page (a crashed
        -- process never reaches the catch below): that counts as a failed attempt.
        "attempts" = CASE WHEN "status" = 'running' THEN "attempts" + 1 ELSE "attempts" END,
        "started_at" = COALESCE("started_at", CURRENT_TIMESTAMP),
        "heartbeat_at" = CURRENT_TIMESTAMP
    WHERE "publish_request_id" = ${publishRequestId} AND "collection" = ${collection}
      AND "attempts" < ${STORAGE_MIGRATION_MAX_ATTEMPTS}::int
      AND ${REINDEX_DELAY_PASSED}
      AND ("status" = 'pending'
        OR ("status" = 'running'
          AND "heartbeat_at" < CURRENT_TIMESTAMP - ${STALE_INTERVAL}))
    RETURNING *
  `) as Record<string, unknown>[];
  return rows[0] ? toRun(rows[0]) : null;
}

/** Persist the run, only while this runner still holds the claim (else {@link StorageMigrationClaimLost}). */
async function save(run: StorageMigrationRun, done: boolean): Promise<void> {
  const rows = (await raw().$queryRaw`
    UPDATE "app_storage_migration_runs"
    SET "status" = ${run.status},
        "cursor" = ${run.cursor === null ? null : JSON.stringify(run.cursor)}::jsonb,
        "scanned" = ${run.scanned}::int,
        "migrated" = ${run.migrated}::int,
        "unchanged" = ${run.unchanged}::int,
        "failed" = ${run.failed}::int,
        "invalid" = ${run.invalid}::int,
        "failures" = ${JSON.stringify(run.failures)}::jsonb,
        "last_error" = ${run.lastError},
        "attempts" = ${run.attempts}::int,
        "heartbeat_at" = CURRENT_TIMESTAMP,
        "finished_at" = CASE WHEN ${done}::boolean THEN CURRENT_TIMESTAMP ELSE NULL END
    WHERE "publish_request_id" = ${run.publishRequestId} AND "collection" = ${run.collection}
      AND "claim_token" = ${run.claimToken}
    RETURNING 1
  `) as unknown[];
  if (rows.length === 0) throw new StorageMigrationClaimLost(run);
}

/**
 * The collection as the approved request declares it; whether a newer approval superseded it; and
 * `awaitingApproval` while the request is still pending (reserved at approve, approval not written yet — or an
 * approve that failed and will be retried). The collection carries its current schema major
 * (`DocCollection.schemaMajor`, derived against the enforced manifest), which every document the
 * run rewrites is stamped with, as a write is.
 */
async function loadTarget(
  run: Pick<StorageMigrationRun, 'publishRequestId' | 'collection' | 'appBlockId'>
): Promise<{
  collection: DocCollection | null;
  superseded: boolean;
  awaitingApproval?: boolean;
  /** The enforced manifest the collection's major was derived against. */
  head?: EnforcedManifest;
}> {
  const request = await dbWrite.appBlockPublishRequest.findUnique({
    where: { id: run.publishRequestId },
    select: { slug: true, manifest: true, status: true },
  });
  if (request?.status === 'pending')
    return { collection: null, superseded: false, awaitingApproval: true };
  if (!request || request.status !== 'approved') return { collection: null, superseded: true };
  const latest = await dbWrite.appBlockPublishRequest.findFirst({
    where: { slug: request.slug, status: 'approved' },
    orderBy: { reviewedAt: 'desc' },
    select: { id: true, manifest: true },
  });
  // A later approval supersedes the run only if it changed THIS collection's storage (the gate
  // refuses that while the run is open; this is the defensive half). One that left it alone
  // continues the run, against the latest approved declaration — the same storage config, and
  // whatever else (indexes) the store now enforces for the collection.
  let manifest: unknown = request.manifest;
  if (latest && latest.id !== run.publishRequestId) {
    if (
      collectionStorageKey(latest.manifest, run.collection) !==
      collectionStorageKey(request.manifest, run.collection)
    ) {
      return { collection: null, superseded: true };
    }
    manifest = latest.manifest;
  }
  const config = parseManifestStorage(manifest, APP_STORAGE_ALL_FEATURES_ON).collections.get(
    run.collection
  );
  if (!config) return { collection: null, superseded: false };
  const head = await dbWrite.appBlock.findUnique({
    where: { id: run.appBlockId },
    select: { manifest: true, updatedAt: true },
  });
  const enforced = enforcedManifestOf(head);
  const schemaMajor = await resolveSchemaMajor({
    appBlockId: run.appBlockId,
    head: enforced,
    collection: run.collection,
  });
  return {
    collection: { name: run.collection, config, schemaMajor },
    superseded: false,
    head: enforced,
  };
}

/** Serves a body as stored: a serve-time run of a collection with no chain reindexes from it. */
const AS_STORED: DocServe = { body: (data) => data };

/** What one page of a run does ({@link decideRunPage}). */
export type RunPageMode =
  | { mode: 'serve'; served: DocServe }
  | { mode: 'data' }
  | { mode: 'wait'; reason: string };

/**
 * THE per-page decision of a run, read again before EVERY page:
 *   - SERVE TIME on (`app-blocks-storage-serve-time`): a serve-time app's documents are never
 *     rewritten in place, so its run, whatever ops it was reserved with (one reserved before the
 *     flag, and held, included), is a REINDEX ONLY: index rows from each document's served body,
 *     its stored body, version and stamp left as they are. Reindex-only rather than superseded: a
 *     run reserved for a rename or default of an indexed field is exactly the one whose index rows
 *     the served body changes. A chain that cannot be derived (the history read failed) THROWS, so
 *     the page counts an attempt and is retried, never reindexed from the stored shape and
 *     completed; a collection with no chain is served as stored.
 *   - Serve time off: the declared ops run in place, but only while the operator HOLD reads off
 *     too. A run claimed past the hold (serve time was on then) never applies data ops under it.
 *   - Either flag unreadable: WAIT (pending, no attempt). Both are read fail-closed
 *     (`readAppFlag`): an unreachable Flipt never lets a page rewrite in place.
 */
export async function decideRunPage(
  run: Pick<StorageMigrationRun, 'appBlockId' | 'collection'>,
  head: EnforcedManifest | undefined
): Promise<RunPageMode> {
  const serveTime = await readServeTime(run.appBlockId);
  if (serveTime === null) {
    return { mode: 'wait', reason: 'app-blocks-storage-serve-time could not be read' };
  }
  if (serveTime) {
    if (!head) return { mode: 'serve', served: AS_STORED };
    const derivation = await collectionMajors.derivation({ appBlockId: run.appBlockId, head });
    const current = currentCollectionMajors(derivation).get(run.collection);
    const majors = derivation.collections.get(run.collection);
    if (current === undefined || !majors) return { mode: 'serve', served: AS_STORED };
    return {
      mode: 'serve',
      served: serveAtCurrentMajor(
        { current, majors: majors.majors, migrations: majors.migrations },
        { appBlockId: run.appBlockId, collection: run.collection }
      ),
    };
  }
  const held = await readAppFlag('APP_BLOCKS_STORAGE_MIGRATION_HOLD', run.appBlockId);
  if (held !== false) {
    return {
      mode: 'wait',
      reason:
        held === null
          ? 'app-blocks-storage-migration-hold could not be read'
          : 'held by app-blocks-storage-migration-hold',
    };
  }
  return { mode: 'data' };
}

/**
 * Run (or continue) one run for at most `maxPages` pages, persisting after each page through
 * `persist`. Returns the run as it was left. Never throws for a document. A page that throws
 * counts one failed attempt and leaves the run `pending` for the next job run — or `failed`, with
 * the error, once {@link STORAGE_MIGRATION_MAX_ATTEMPTS} consecutive attempts have failed.
 */
export async function advanceStorageMigrationRun(
  run: StorageMigrationRun,
  deps: {
    store?: DocStoreMaintenance;
    persist: (run: StorageMigrationRun, done: boolean) => Promise<void>;
    load?: typeof loadTarget;
    /** Read before every page ({@link decideRunPage}). */
    decide?: typeof decideRunPage;
    maxPages?: number;
    pageSize?: number;
  }
): Promise<StorageMigrationRun> {
  const store = deps.store ?? getDocStoreMaintenance();
  const load = deps.load ?? loadTarget;
  const decide = deps.decide ?? decideRunPage;
  const maxPages = deps.maxPages ?? STORAGE_MIGRATION_MAX_PAGES;
  const state: StorageMigrationRun = { ...run, status: 'running' };
  for (let page = 0; page < maxPages; page++) {
    let target: Awaited<ReturnType<typeof loadTarget>>;
    try {
      target = await load(state);
    } catch (err) {
      // Our own database could not be read: transient, not this run's fault.
      state.status = 'pending';
      state.lastError = err instanceof Error ? err.message.slice(0, 500) : String(err);
      await deps.persist(state, false);
      return state;
    }
    if (target.awaitingApproval) {
      state.status = 'pending';
      await deps.persist(state, false);
      return state;
    }
    if (target.superseded) {
      state.status = 'superseded';
      await deps.persist(state, true);
      return state;
    }
    if (!target.collection) {
      state.status = 'failed';
      state.lastError = `the approved manifest does not declare collection ${state.collection}`;
      await deps.persist(state, true);
      return state;
    }
    const collection = target.collection;
    let result;
    try {
      const page = await decide(state, target.head);
      if (page.mode === 'wait') {
        state.status = 'pending';
        state.lastError = `waiting: ${page.reason}`;
        await deps.persist(state, false);
        return state;
      }
      result =
        page.mode === 'serve'
          ? await store.migrateDocuments(state.appBlockId, collection, () => null, {
              after: state.cursor,
              limit: deps.pageSize ?? STORAGE_MIGRATION_PAGE,
              reindex: true,
              served: page.served,
            })
          : await store.migrateDocuments(
              state.appBlockId,
              collection,
              (data) => applyMigrationOps(data, state.ops, collection.config.schema),
              {
                after: state.cursor,
                limit: deps.pageSize ?? STORAGE_MIGRATION_PAGE,
                ...(state.reindex ? { reindex: true } : {}),
              }
            );
    } catch (err) {
      const message = err instanceof Error ? err.message.slice(0, 500) : String(err);
      // Transient, or ours (the store switched off, unreachable, lock contention): not this run's
      // fault, so not an attempt. The run stays pending and is retried.
      const transient = TRANSIENT_STORE_CODES.find((code) => isDocStoreError(err, code));
      if (transient) {
        state.status = 'pending';
        // Prefixed with the code, so the approve gate can say WHY the run waits (storage off).
        state.lastError = `${transient}: ${message}`;
        await deps.persist(state, false);
        return state;
      }
      state.attempts += 1;
      const exhausted = state.attempts >= STORAGE_MIGRATION_MAX_ATTEMPTS;
      state.status = exhausted ? 'failed' : 'pending';
      state.lastError = exhausted
        ? `gave up after ${state.attempts} failed attempts: ${message}`
        : message;
      await deps.persist(state, exhausted);
      if (exhausted) return state;
      throw err;
    }
    state.scanned += result.scanned;
    state.migrated += result.migrated;
    state.unchanged += result.unchanged;
    state.failed += result.failed;
    state.invalid += result.invalid;
    state.failures = [...state.failures, ...result.failures].slice(0, FAILURE_SAMPLES_KEPT);
    state.cursor = result.next;
    state.lastError = null;
    state.attempts = 0;
    if (result.next === null) {
      state.status = state.failed > 0 ? 'completed_with_failures' : 'completed';
      await deps.persist(state, true);
      return state;
    }
    await deps.persist(state, false);
  }
  // Out of budget: hand the rest to the next job run.
  state.status = 'pending';
  await deps.persist(state, false);
  return state;
}

function summary(run: StorageMigrationRun) {
  return {
    publishRequestId: run.publishRequestId,
    collection: run.collection,
    appBlockId: run.appBlockId,
    status: run.status,
    scanned: run.scanned,
    migrated: run.migrated,
    unchanged: run.unchanged,
    failed: run.failed,
    invalid: run.invalid,
    failures: run.failures,
    lastError: run.lastError,
    attempts: run.attempts,
  };
}

/** Whether the operator holds this app's migration runs (`app-blocks-storage-migration-hold`). */
export function isStorageMigrationHeld(appBlockId: string): Promise<boolean> {
  return isAppFlagOn('APP_BLOCKS_STORAGE_MIGRATION_HOLD', appBlockId);
}

/** Whether reindex runs are on for this app (`app-blocks-storage-index-backfill`); off = as before. */
export function isIndexBackfillOn(appBlockId: string): Promise<boolean> {
  return isAppFlagOn('APP_BLOCKS_STORAGE_INDEX_BACKFILL', appBlockId);
}

/** The JSON Pointers a migration op reads or writes. */
function opPaths(op: MigrationMutationOp): string[] {
  return op.op === 'rename' ? [op.from, op.to] : [op.path];
}

/** Whether an index (a dot path) and an op's pointer name the same field, a parent or a child. */
function indexTouchedBy(index: string, pointer: string): boolean {
  const a = index.split('.');
  const b = jsonPointerSegments(pointer);
  const n = Math.min(a.length, b.length);
  return a.slice(0, n).every((seg, i) => seg === b[i]);
}

/**
 * THE runs an approve reserves for a SERVE-TIME app (`app-blocks-storage-serve-time` on): no data
 * run, ever (`plans` empty: the platform never rewrites a stored body), and a reindex run for each
 * collection whose plan touches a declared index of `next` (a rename to or from it, a default or
 * remove of it, its parent or a child), building those indexes, merged with `reindex` (the index
 * rebuilds planned anyway). Served reads carry old-shape bodies through the chain, and the reindex
 * gives those documents index rows from the served body (`decideRunPage`), so a filter or sort on a
 * renamed or defaulted index finds them.
 */
export function serveTimeRunPlan(args: {
  plans: ReadonlyMap<string, readonly MigrationMutationOp[]>;
  reindex: ReadonlyMap<string, ReindexOp>;
  next: unknown;
}): {
  plans: ReadonlyMap<string, readonly MigrationMutationOp[]>;
  reindex: Map<string, ReindexOp>;
} {
  const declared = parseManifestStorage(args.next, APP_STORAGE_ALL_FEATURES_ON).collections;
  const reindex = new Map(args.reindex);
  for (const [collection, ops] of args.plans) {
    const indexes = [...(declared.get(collection)?.indexes.keys() ?? [])];
    const touched = indexes.filter((index) =>
      ops.some((op) => opPaths(op).some((p) => indexTouchedBy(index, p)))
    );
    if (touched.length === 0) continue;
    const build = new Set([...(reindex.get(collection)?.build ?? []), ...touched]);
    reindex.set(collection, { op: 'reindex', build: [...build].sort() });
  }
  return { plans: new Map(), reindex };
}

/**
 * THE reindex plan of an approve: for every collection `next` declares, a reindex op building
 * - the indexes added or re-typed against `prev` (what the store enforced before this approve);
 * - unless the collection has a completed reindex run (`history.reindexed`), every declared index
 *   that some earlier declaration of the collection (`prev` or any `approved` manifest) did not
 *   declare with the same type (an index added while the flag was off);
 * - the still-declared indexes a FINISHED but not completed reindex run of the collection was
 *   building (`history.retry`): the retry of a failed run.
 * A collection no earlier version declared has no documents and is never planned; a version that
 * only removes an index plans nothing.
 */
export function planIndexRebuilds(
  prev: unknown,
  next: unknown,
  approved: readonly unknown[] = [],
  history: Partial<Pick<ReindexState, 'reindexed' | 'retry'>> = {}
): Map<string, ReindexOp> {
  const collectionsOf = (m: unknown) =>
    parseManifestStorage(m, APP_STORAGE_ALL_FEATURES_ON).collections;
  const before = collectionsOf(prev);
  const declarations = [prev, ...approved].map(collectionsOf);
  const plan = new Map<string, ReindexOp>();
  for (const [name, decl] of collectionsOf(next)) {
    const earlier = declarations.flatMap((c) => {
      const d = c.get(name);
      return d ? [d] : [];
    });
    if (earlier.length === 0) continue;
    const old = before.get(name);
    const retry = history.retry?.get(name);
    const build = new Set<string>();
    for (const [index, type] of decl.indexes) {
      if (old && old.indexes.get(index) !== type) build.add(index);
      if (!history.reindexed?.has(name) && earlier.some((d) => d.indexes.get(index) !== type)) {
        build.add(index);
      }
      if (retry?.has(index)) build.add(index);
    }
    if (build.size > 0) plan.set(name, { op: 'reindex', build: [...build].sort() });
  }
  return plan;
}

/** One reindex run as {@link reindexState} reads it. */
export type ReindexRunRow = { collection: string; status: string; build: string[] };

/** {@link reindexState}'s answer, by collection. */
export type ReindexState = {
  /** Indexes not served: built by a run after the collection's last completed one. */
  building: Map<string, Set<string>>;
  /** Collections with at least one completed run. */
  reindexed: Set<string>;
  /** Of `building`, the indexes of FINISHED runs (failed, completed with failures): to re-plan. */
  retry: Map<string, Set<string>>;
};

const FINISHED_UNREINDEXED = new Set(['failed', 'completed_with_failures']);

/**
 * THE building rule, over one app's reindex runs in creation order. Only a run with status
 * `completed` rebuilt the indexes: it finished with `failed` = 0, and `failed` counts exactly the
 * documents whose transaction rolled back (a stored value the index type refuses is reindexed, not
 * failed: `migrateDocuments`). A completed run rebuilt EVERY index its collection declared when it
 * ran, so it clears whatever earlier runs were building. Any other run after it, except a
 * superseded one, keeps its `build` indexes building; a finished one's are also `retry`.
 */
export function reindexState(runs: readonly ReindexRunRow[]): ReindexState {
  const building = new Map<string, Set<string>>();
  const retry = new Map<string, Set<string>>();
  const reindexed = new Set<string>();
  const add = (into: Map<string, Set<string>>, run: ReindexRunRow) => {
    if (run.build.length === 0) return;
    into.set(run.collection, new Set([...(into.get(run.collection) ?? []), ...run.build]));
  };
  for (const run of runs) {
    if (run.status === 'completed') {
      building.delete(run.collection);
      retry.delete(run.collection);
      reindexed.add(run.collection);
    } else if (run.status !== 'superseded') {
      add(building, run);
      if (FINISHED_UNREINDEXED.has(run.status)) add(retry, run);
    }
  }
  return { building, reindexed, retry };
}

/**
 * An app's reindex runs (only `collection`'s when given), oldest first, from the main database's
 * primary. A missing runs table means no run exists.
 */
async function loadReindexRuns(appBlockId: string, collection?: string): Promise<ReindexRunRow[]> {
  let rows: Record<string, unknown>[];
  try {
    rows = (await raw().$queryRaw`
      SELECT "collection", "status", "ops" FROM "app_storage_migration_runs"
      WHERE "app_block_id" = ${appBlockId}
        AND (${collection ?? null}::text IS NULL OR "collection" = ${collection ?? null}::text)
        AND "ops" @> '[{"op":"reindex"}]'::jsonb
      ORDER BY "created_at", "publish_request_id"
    `) as Record<string, unknown>[];
  } catch (err) {
    if (await isRunsTableMissing(err)) return [];
    throw err;
  }
  return rows.flatMap((r) => {
    const op = (Array.isArray(r.ops) ? (r.ops as unknown[]) : []).find(isReindexOp);
    return op
      ? [{ collection: r.collection as string, status: r.status as string, build: op.build }]
      : [];
  });
}

/**
 * The indexes of an app's collections still being built ({@link reindexState}), keyed by
 * collection; only `collection` when given. Callers serve only indexes the collection still
 * declares.
 */
export async function buildingIndexesFor(
  appBlockId: string,
  collection?: string
): Promise<Map<string, Set<string>>> {
  return reindexState(await loadReindexRuns(appBlockId, collection)).building;
}

/** The app's reindex history, for {@link planIndexRebuilds}. */
export async function reindexHistory(appBlockId: string): Promise<ReindexState> {
  return reindexState(await loadReindexRuns(appBlockId));
}

/**
 * Claim and advance every claimable run of one request (all of one app). Never rejects. While the
 * app is HELD ({@link isStorageMigrationHeld}) nothing is claimed. Each of the request's runs the
 * job could take — pending, or running with a stale heartbeat (its runner died, or it was claimed
 * just before the hold) — instead gets its heartbeat touched, and a stale running one goes back to
 * `pending` with its claim cleared (cursor and counts kept, no attempt added; a live runner's
 * claim, with a fresh heartbeat, is never touched). So the job's least-recently-touched-first
 * sweep rotates held runs behind other apps' runs instead of picking them first every time.
 */
export async function runStorageMigrationsForRequest(
  publishRequestId: string,
  collections: readonly string[],
  appBlockId: string
): Promise<{ held: boolean }> {
  // A serve-time app's runs never rewrite a document (`decideRunPage`), so the hold (see OPERATOR
  // HOLD) does not park them; a page that would apply data ops reads the hold again itself.
  if ((await isStorageMigrationHeld(appBlockId)) && !(await isServeTimeOn(appBlockId))) {
    try {
      await raw().$queryRaw`
        UPDATE "app_storage_migration_runs"
        SET "status" = 'pending',
            "claim_token" = CASE WHEN "status" = 'running' THEN NULL ELSE "claim_token" END,
            "heartbeat_at" = CURRENT_TIMESTAMP
        WHERE "publish_request_id" = ${publishRequestId}
          AND "collection" = ANY(${[...collections]}::text[])
          AND ("status" = 'pending'
            OR ("status" = 'running'
              AND "heartbeat_at" < CURRENT_TIMESTAMP - ${STALE_INTERVAL}))
        RETURNING 1
      `;
    } catch (err) {
      log('error', {
        publishRequestId,
        appBlockId,
        message: `could not touch the held runs' heartbeat: ${
          err instanceof Error ? err.message : String(err)
        }`,
      });
    }
    log('info', {
      publishRequestId,
      appBlockId,
      collections,
      held: true,
      message:
        'storage migration run held by the operator flag app-blocks-storage-migration-hold: not claimed, left pending',
    });
    return { held: true };
  }
  for (const collection of collections) {
    try {
      const run = await claim(publishRequestId, collection);
      if (!run) continue;
      const left = await advanceStorageMigrationRun(run, { persist: save });
      log('info', summary(left));
    } catch (err) {
      // A lost claim is another runner's run now: nothing to report as an error.
      log(err instanceof StorageMigrationClaimLost ? 'info' : 'error', {
        publishRequestId,
        collection,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { held: false };
}

/**
 * The approve hook: record the plan and start it in the background. Never rejects and never
 * blocks the approval on the run itself. {@link reserveStorageMigrationRuns} already inserted the
 * rows before the approval was written, so this insert is a backstop (`ON CONFLICT DO NOTHING`);
 * should it fail, the reserved rows are still picked up by the job.
 */
export async function startStorageMigrationsOnApprove(args: {
  publishRequestId: string;
  appBlockId: string;
  plans: ReadonlyMap<string, readonly MigrationMutationOp[]>;
  reindex?: ReadonlyMap<string, ReindexOp>;
}): Promise<void> {
  const { collections } = runRows(args.plans, args.reindex);
  if (collections.length === 0) return;
  try {
    await recordStorageMigrationRuns(args);
  } catch (err) {
    log('error', {
      publishRequestId: args.publishRequestId,
      message: `could not re-record the storage migration plan (the rows reserved before the approval are still run by the job): ${
        err instanceof Error ? err.message : String(err)
      }`,
    });
  }
  void runStorageMigrationsForRequest(args.publishRequestId, collections, args.appBlockId);
}

/** Runs the job resumes per invocation at most. */
export const STORAGE_MIGRATION_JOB_BATCH = 10;

/**
 * The job's sweep: every pending run, and every running one whose heartbeat went stale, under the
 * attempt cap. Least recently touched first (`heartbeat_at`, never-started first), so a run that
 * keeps failing rotates behind newer runs instead of holding the batch. Returns the runs it
 * advanced and the runs it left alone because their app is HELD ({@link isStorageMigrationHeld});
 * a missing table reads as nothing to do. The cap cleanup never touches a held run that is below
 * the cap: a held run is never claimed, so it gains no attempt.
 */
export async function resumeStorageMigrationRuns(
  opts: { limit?: number; checkIfCanceled?: () => void } = {}
): Promise<{ advanced: number; held: number; tableMissing: boolean }> {
  let rows: Record<string, unknown>[];
  try {
    // A run at the attempt cap is never claimable again, so it would stay open — and block
    // approves — forever: one left `pending` (a reclaim raised it to the cap, then a transient
    // error saved it), or `running` with a stale heartbeat (its runner died once more).
    await raw().$queryRaw`
      UPDATE "app_storage_migration_runs"
      SET "status" = 'failed', "finished_at" = CURRENT_TIMESTAMP,
          "last_error" = 'gave up: the run reached the attempt cap without finishing (its last error, if any, was: ' || COALESCE("last_error", 'none') || ')'
      WHERE "attempts" >= ${STORAGE_MIGRATION_MAX_ATTEMPTS}::int
        AND ("status" = 'pending'
          OR ("status" = 'running' AND "heartbeat_at" < CURRENT_TIMESTAMP - ${STALE_INTERVAL}))
      RETURNING 1
    `;
    rows = (await raw().$queryRaw`
      SELECT "publish_request_id", "collection", "app_block_id" FROM "app_storage_migration_runs"
      WHERE "attempts" < ${STORAGE_MIGRATION_MAX_ATTEMPTS}::int
        AND ${REINDEX_DELAY_PASSED}
        AND ("status" = 'pending'
          OR ("status" = 'running'
            AND "heartbeat_at" < CURRENT_TIMESTAMP - ${STALE_INTERVAL}))
      ORDER BY "heartbeat_at" NULLS FIRST, "created_at"
      LIMIT ${opts.limit ?? STORAGE_MIGRATION_JOB_BATCH}::int
    `) as Record<string, unknown>[];
  } catch (err) {
    if (await isRunsTableMissing(err)) return { advanced: 0, held: 0, tableMissing: true };
    throw err;
  }
  let advanced = 0;
  let held = 0;
  for (const r of rows) {
    opts.checkIfCanceled?.();
    const outcome = await runStorageMigrationsForRequest(
      r.publish_request_id as string,
      [r.collection as string],
      r.app_block_id as string
    );
    if (outcome.held) held += 1;
    else advanced += 1;
  }
  return { advanced, held, tableMissing: false };
}
