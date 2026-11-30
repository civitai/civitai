// App Storage ERASE — the purge behind a migration plan's `erase` op: an erase op, and a sweep that
// deletes its stored values once the retention period after the approve has passed.
//
// WHAT AN ERASE IS: a `remove` whose stored values are also deleted. Served, it is a `remove`: it
// covers the same breaking changes (`migrationOpCovers`), the in-place run applies it as one
// (`applyMigrationOps`), and the serve-time chain and the registry's `x-migrateFrom` carry it as a
// `remove` step (`migrateSteps`). A `remove` keeps the field's old values in the stored bodies,
// unserved at the newest major; an `erase` deletes them {@link APP_STORAGE_ERASE_RETENTION_DAYS}
// days after the version is approved.
//
// WHICH DOCUMENTS: a production document (every key space, hidden ones included) whose body was
// written BEFORE the erasing version, the one that minted major `k`: stamped with a major below `k`,
// or unstamped and last written before the run was recorded. A document stamped `k` or later was
// written under the new schema, and its value at the path (one the new schema may still allow) is
// new data: it is never touched. An unstamped document written after the run was recorded has an
// unknown major, so it is SKIPPED (`unknown_major`), never guessed at.
//
// WHERE THE VALUE IS: a body stamped `j < k` is in major `j`'s shape, and the erased field, a path
// of major `k - 1`'s shape, is at the same path in it only if no step of majors `j + 1` to `k - 1`
// touches that path, a parent of it or a field inside it (a rename could have moved it there).
// When one does, the document is SKIPPED (`moved_by_chain`) for that path rather than a wrong field
// deleted; an unstamped body is checked against every major from 2. The purge then deletes the
// field from the stored body, whatever its value: the newest-major served body is unchanged, since
// the chain drops it there anyway, and the stamp is left as it was.
//
// A rewritten document is written as a migration rewrite is (`migrateDocuments`): a new version and
// seq, `updated_at` now, its index rows re-derived (so no index row keeps the erased value), its
// size delta refunded. NOT purged here: purge dumps (their own 30-day expiry), `dev:` and `rev:`
// namespaces (test data), and database backups.
//
// THE RECORD: one row per (publish request, collection) in `app_storage_erase_runs` (main database,
// raw SQL only; MANUAL-APPLY migration `20271213120000_app_storage_erase_runs`), reserved at
// approve before the approval is written ({@link reserveStorageEraseRuns}, which refuses the approve
// while the table is missing, so an approved erase always has its row). The row holds the paths,
// `due_at`, the status, the cursor and the counts scanned / erased / unchanged / skipped / failed
// with a sample of the skipped and failed documents.
//
// THE SWEEP: `run-storage-erasures` ({@link resumeStorageEraseRuns}) claims due rows, at most
// {@link STORAGE_ERASE_JOB_BATCH} per invocation and {@link STORAGE_ERASE_MAX_PAGES} pages of
// {@link STORAGE_ERASE_PAGE} documents per row, under a claim token with a heartbeat, so a dead
// runner's row is re-claimed and a stale runner's save is refused. Every step is idempotent (a
// purged document has no field left to delete), so a re-run of a page is safe. A run whose request
// was never approved is `superseded`. The migration hold does not apply: an erase deletes what the
// author asked to have deleted, and its own flag is its switch.
//
// GATE: the Flipt flag `app-blocks-storage-erase`, per app ({@link isStorageEraseOn}). Off: a
// manifest declaring any `erase` is refused at submit and approve ({@link assertStorageEraseAllowed}),
// a due run is not claimed, and a claimed run stops before its next page (it waits, and resumes
// where it stopped once the flag is on).

import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { dbWrite } from '~/server/db/client';
import { logToAxiom } from '~/server/logging/client';
import type {
  DocStoreMaintenance,
  MigrationCursor,
  MigrationDocStamp,
} from '~/server/services/apps/doc-store';
import { getDocStoreMaintenance } from '~/server/services/apps/doc-store-maintenance.instance';
import { approvedAsOf, enforcedManifestOf } from '~/server/services/apps/doc-store-schema-major';
import {
  FAILURE_SAMPLES_KEPT,
  isAppFlagOn,
  TRANSIENT_STORE_CODES,
} from '~/server/services/apps/storage-migration-run.service';
import { isMissingTableError } from '~/server/services/blocks/missing-table-error';
import type { DocCollection } from '~/server/services/apps/doc-store.types';
import {
  DocStoreMigrationPendingError,
  isDocStoreError,
} from '~/server/services/apps/doc-store.types';
import type { CollectionMajors, MigrateStep } from '~/server/services/apps/storage-schema-majors';
import {
  deriveCollectionMajors,
  manifestHistory,
} from '~/server/services/apps/storage-schema-majors';
import type { MigrationMutationOp } from '~/server/services/apps/storage-schema-migrations';
import { applyMigrationOps } from '~/server/services/apps/storage-schema-migrations';
import {
  APP_STORAGE_ALL_FEATURES_ON,
  APP_STORAGE_ERASE_RETENTION_DAYS,
  jsonPointerCovers,
  parseManifestStorage,
} from '~/shared/constants/block-storage.constants';

/** Documents per page (one `migrateDocuments` call). */
export const STORAGE_ERASE_PAGE = 100;
/** Pages one row advances at most per invocation. */
export const STORAGE_ERASE_MAX_PAGES = 50;
/** Rows the job advances per invocation at most. */
export const STORAGE_ERASE_JOB_BATCH = 5;
/** Consecutive failed attempts after which a run is `failed` and no longer picked. */
export const STORAGE_ERASE_MAX_ATTEMPTS = 5;
/** A `running` row whose heartbeat is older than this is taken to be abandoned and re-claimed. */
export const STORAGE_ERASE_STALE_MINUTES = 15;
/** Inlined (`make_interval` has int4 overloads only, and Prisma binds a number as int8). */
const STALE_INTERVAL = Prisma.raw(`make_interval(mins => ${STORAGE_ERASE_STALE_MINUTES})`);
const RETENTION_INTERVAL = Prisma.raw(`make_interval(days => ${APP_STORAGE_ERASE_RETENTION_DAYS})`);

/** Why a document holding an erased field was left as it was. */
export type EraseSkipCode = 'unknown_major' | 'moved_by_chain';

export const STORAGE_ERASE_STATUSES = [
  'pending',
  'running',
  'completed',
  'completed_with_failures',
  'failed',
  'superseded',
] as const;
export type StorageEraseStatus = (typeof STORAGE_ERASE_STATUSES)[number];

export type StorageEraseRun = {
  publishRequestId: string;
  collection: string;
  appBlockId: string;
  paths: string[];
  /** When the row was recorded: an unstamped document written after it is not erased. */
  createdAt: Date;
  status: StorageEraseStatus;
  cursor: MigrationCursor | null;
  scanned: number;
  erased: number;
  unchanged: number;
  skipped: number;
  failed: number;
  failures: { scopeUid: number; key: string; code: string }[];
  lastError: string | null;
  attempts: number;
  claimToken: string | null;
};

/** A save by a runner whose claim was taken over (its heartbeat went stale). */
export class StorageEraseClaimLost extends Error {
  constructor(run: Pick<StorageEraseRun, 'publishRequestId' | 'collection'>) {
    super(
      `storage erase run ${run.publishRequestId}/${run.collection} was re-claimed by another runner`
    );
    this.name = 'StorageEraseClaimLost';
  }
}

type RawClient = {
  $queryRaw: (query: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
};
const raw = () => dbWrite as unknown as RawClient;

const isEraseTableMissing = (err: unknown) => isMissingTableError(err);

function log(type: 'info' | 'error', fields: Record<string, unknown>): void {
  logToAxiom({ name: 'app-storage-erase-run', type, ...fields }, 'app-blocks');
}

// ---------------------------------------------------------------------------------------------
// The plan and the gate.

/** Each collection's `erase` paths in a migration plan (`checkStorageMigrations`' `plans`). */
export function erasePlansOf(
  plans: ReadonlyMap<string, readonly MigrationMutationOp[]>
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [collection, ops] of plans) {
    const paths = ops.flatMap((op) => (op.op === 'erase' ? [op.path] : []));
    if (paths.length > 0) out.set(collection, paths);
  }
  return out;
}

/**
 * Whether erase is on for this app (`app-blocks-storage-erase`, entityId = the app block id). Never
 * rejects: absent, off, unreachable or an error reads as off.
 */
export function isStorageEraseOn(appBlockId: string): Promise<boolean> {
  return isAppFlagOn('APP_BLOCKS_STORAGE_ERASE', appBlockId);
}

/** The refusal of a version whose plan erases, for an app erase is not on for. */
export function eraseNotAvailableRefusal(erasures: ReadonlyMap<string, readonly string[]>): string {
  const listed = [...erasures]
    .map(
      ([c, paths]) => `storage.collections.${c} (${paths.map((p) => JSON.stringify(p)).join(', ')})`
    )
    .join('; ');
  return `"erase" migration ops are not available for this app yet: ${listed}. Use "remove" instead, which covers the same changes and keeps the stored values unserved.`;
}

/**
 * Each collection's DECLARED `erase` paths in a manifest, whether or not they cover a breaking
 * change (an unparseable storage declares none: the validator refuses it on its own).
 */
export function declaredErasuresOf(manifest: unknown): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const parsed = parseManifestStorage(manifest, APP_STORAGE_ALL_FEATURES_ON);
  if (parsed.errors.length > 0) return out;
  for (const [collection, declared] of parsed.collections) {
    const paths = (declared.migrations ?? []).flatMap((op) => (op.op === 'erase' ? [op.path] : []));
    if (paths.length > 0) out.set(collection, paths);
  }
  return out;
}

/**
 * THE gate, at submit and at approve: refuses a manifest that declares ANY `erase` unless erase is
 * on for the app. Not only the erases that cover a breaking change (the plan's): one that covers
 * nothing never runs, but an approve still writes it into the enforced manifest, and code that
 * cannot parse `erase` (a rollback, a canary, the registry adapter) then refuses the app's whole
 * storage. A first version has no app to be on for, so any erase in it is refused.
 */
export async function assertStorageEraseAllowed(args: {
  appBlockId: string | null | undefined;
  manifest: unknown;
  isOn?: (appBlockId: string) => Promise<boolean>;
}): Promise<void> {
  const erasures = declaredErasuresOf(args.manifest);
  if (erasures.size === 0) return;
  const on = args.appBlockId ? await (args.isOn ?? isStorageEraseOn)(args.appBlockId) : false;
  if (!on) throw new Error(eraseNotAvailableRefusal(erasures));
}

const TABLE_MISSING_REFUSAL =
  'Cannot approve: this version erases stored App Storage fields, but the app_storage_erase_runs table does not exist yet. Apply migration 20271213120000_app_storage_erase_runs first, then approve again.';

/**
 * Record one `pending` erase run per collection whose plan erases, due
 * {@link APP_STORAGE_ERASE_RETENTION_DAYS} days from now, in ONE statement. Called on approve,
 * before the approval is written: a missing table REFUSES the approve (an approved erase with no
 * row would never purge). Idempotent: an approve retried after a failure (the request still pending)
 * moves a run that has made no progress (no cursor, nothing scanned) to the new due time, so the
 * period runs from the approve that held, and keeps its first `created_at`, the earlier and so
 * stricter cut for unstamped documents. Progress, not `started_at`: the sweep claims a due run
 * whose request is still awaiting approval (which sets `started_at`) and leaves it untouched.
 * A no-op for a plan with no erase.
 */
export async function reserveStorageEraseRuns(args: {
  appBlockId: string;
  publishRequestId: string;
  plans: ReadonlyMap<string, readonly MigrationMutationOp[]>;
}): Promise<void> {
  const erasures = erasePlansOf(args.plans);
  if (erasures.size === 0) return;
  const collections = [...erasures.keys()];
  const paths = collections.map((c) => JSON.stringify(erasures.get(c)));
  try {
    await raw().$queryRaw`
      INSERT INTO "app_storage_erase_runs"
        ("publish_request_id", "collection", "app_block_id", "paths", "due_at")
      SELECT ${args.publishRequestId}, p.collection, ${args.appBlockId}, p.paths::jsonb,
        CURRENT_TIMESTAMP + ${RETENTION_INTERVAL}
      FROM unnest(${collections}::text[], ${paths}::text[]) AS p(collection, paths)
      ON CONFLICT ("publish_request_id", "collection") DO UPDATE
        SET "paths" = EXCLUDED."paths", "due_at" = EXCLUDED."due_at"
        WHERE "app_storage_erase_runs"."cursor" IS NULL AND "app_storage_erase_runs"."scanned" = 0
      RETURNING 1
    `;
  } catch (err) {
    if (isEraseTableMissing(err)) throw new Error(TABLE_MISSING_REFUSAL);
    throw err;
  }
}

// ---------------------------------------------------------------------------------------------
// What one document loses (pure).

/** The paths a migration step reads or writes. */
function stepPaths(step: MigrateStep): string[] {
  return step.op === 'rename' ? [step.from, step.to] : [step.path];
}

/**
 * Whether `path` is where it was in a body stored under major `from` (null: not known, so every
 * major from 2): no step of majors `from + 1` to `erasingMajor - 1` touches it, a parent of it, or
 * a field inside it.
 */
export function pathStableSince(
  migrations: CollectionMajors['migrations'],
  path: string,
  from: number | null,
  erasingMajor: number
): boolean {
  for (let major = (from ?? 1) + 1; major < erasingMajor; major++) {
    for (const step of migrations[major - 1] ?? []) {
      for (const p of stepPaths(step)) {
        if (jsonPointerCovers(p, path) || jsonPointerCovers(path, p)) return false;
      }
    }
  }
  return true;
}

function holds(data: Record<string, unknown>, path: string): boolean {
  return applyMigrationOps(data, [{ op: 'remove', path }], undefined, 'present') !== null;
}

/**
 * THE per-document rule (see WHICH DOCUMENTS and WHERE THE VALUE IS above): the body with every
 * erased field deleted that this document must lose, or null when it loses none. Each erased field
 * the document holds but must keep for now is reported through `onSkip`.
 */
export function eraseFromDocument(args: {
  data: Record<string, unknown>;
  stamp: Pick<MigrationDocStamp, 'schemaMajor' | 'updatedAt'>;
  paths: readonly string[];
  migrations: CollectionMajors['migrations'];
  /** The major the erasing version minted. */
  erasingMajor: number;
  /** When the run was recorded. */
  recordedAt: Date;
  onSkip: (code: EraseSkipCode) => void;
}): Record<string, unknown> | null {
  const { data, stamp, erasingMajor } = args;
  const major = stamp.schemaMajor !== null && stamp.schemaMajor >= 1 ? stamp.schemaMajor : null;
  if (major !== null && major >= erasingMajor) return null;
  const erase: MigrationMutationOp[] = [];
  for (const path of args.paths) {
    if (!holds(data, path)) continue;
    if (major === null && stamp.updatedAt.getTime() > args.recordedAt.getTime()) {
      args.onSkip('unknown_major');
    } else if (!pathStableSince(args.migrations, path, major, erasingMajor)) {
      args.onSkip('moved_by_chain');
    } else {
      erase.push({ op: 'remove', path });
    }
  }
  if (erase.length === 0) return null;
  return applyMigrationOps(data, erase, undefined, 'present');
}

// ---------------------------------------------------------------------------------------------
// The run.

/** What a run needs to purge: the collection to page, and its majors. */
export type EraseTarget =
  | { kind: 'ready'; collection: DocCollection; majors: CollectionMajors; erasingMajor: number }
  | { kind: 'awaiting_approval' }
  | { kind: 'superseded' }
  | { kind: 'failed'; reason: string };

/**
 * The run's target, from the PRIMARY: its request must be approved (pending: wait; anything else:
 * superseded); the majors are derived from the app's approved history as of the enforced manifest
 * (the stamps' own derivation, `doc-store-schema-major.ts`); the erasing major is the one the
 * request declared the collection under, and must carry a `remove` step for every erased path.
 * The collection is paged under its newest declaration (the enforced manifest's, else the newest
 * approved one that declares it), WITHOUT a schema major, so every stamp is left as it was.
 */
export async function loadEraseTarget(
  run: Pick<StorageEraseRun, 'publishRequestId' | 'collection' | 'appBlockId' | 'paths'>
): Promise<EraseTarget> {
  // primary: whether the approve this run was reserved for has committed (a replica can lag it).
  const request = await dbWrite.appBlockPublishRequest.findUnique({
    where: { id: run.publishRequestId },
    select: { status: true },
  });
  if (request?.status === 'pending') return { kind: 'awaiting_approval' };
  if (!request || request.status !== 'approved') return { kind: 'superseded' };
  const [head, approved] = await Promise.all([
    // primary: the enforced manifest and the history the stamps were derived from (EXACT in
    // `doc-store-schema-major.ts`): a lagging replica would merge two majors.
    dbWrite.appBlock.findUnique({
      where: { id: run.appBlockId },
      select: { manifest: true, updatedAt: true },
    }),
    // primary: as above.
    dbWrite.appBlockPublishRequest.findMany({
      where: { appBlockId: run.appBlockId, status: 'approved' },
      select: { id: true, manifest: true, reviewedAt: true },
    }),
  ]);
  const enforced = enforcedManifestOf(head);
  if (!enforced) return { kind: 'superseded' };
  return eraseTargetOf(run, approvedAsOf(approved ?? [], enforced.revision), enforced.manifest);
}

/** {@link loadEraseTarget}'s rule over the history it read (pure). */
export function eraseTargetOf(
  run: Pick<StorageEraseRun, 'publishRequestId' | 'collection' | 'paths'>,
  approved: readonly { id: string; manifest: unknown; reviewedAt: Date | null }[],
  head: unknown
): EraseTarget {
  const steps = manifestHistory(approved, head);
  const derivation = deriveCollectionMajors(steps);
  const majors = derivation.collections.get(run.collection);
  const erasingMajor = derivation.stepMajors.get(run.publishRequestId)?.get(run.collection);
  if (!majors || erasingMajor === undefined) {
    return {
      kind: 'failed',
      reason: `the approved history does not declare collection ${run.collection} at publish request ${run.publishRequestId}`,
    };
  }
  const minted = majors.migrations[erasingMajor - 1] ?? [];
  const missing = run.paths.filter((p) => !minted.some((s) => s.op === 'remove' && s.path === p));
  if (missing.length > 0) {
    return {
      kind: 'failed',
      reason: `major ${erasingMajor} of collection ${
        run.collection
      } carries no remove step for ${missing.join(', ')}: nothing was erased`,
    };
  }
  // The newest declaration: the enforced manifest's, else the newest approved one.
  const declaration = [...steps]
    .reverse()
    .map((s) => parseManifestStorage(s.manifest, APP_STORAGE_ALL_FEATURES_ON))
    .find((p) => p.errors.length === 0 && p.collections.has(run.collection))
    ?.collections.get(run.collection);
  if (!declaration) {
    return { kind: 'failed', reason: `no approved manifest declares collection ${run.collection}` };
  }
  return {
    kind: 'ready',
    collection: { name: run.collection, config: declaration },
    majors,
    erasingMajor,
  };
}

/**
 * Advance one claimed run for at most `maxPages` pages, persisting after each page. Before each
 * page the erase flag is read again: off leaves the run `pending` where it stopped. Returns the run
 * as it was left. A transient store state (storage off, unreachable, the `schema_major` column not
 * applied) leaves it `pending` without an attempt; any other page failure counts one attempt, and
 * the {@link STORAGE_ERASE_MAX_ATTEMPTS}th leaves it `failed`.
 */
export async function advanceStorageEraseRun(
  run: StorageEraseRun,
  deps: {
    store?: Pick<DocStoreMaintenance, 'migrateDocuments'>;
    persist: (run: StorageEraseRun, done: boolean) => Promise<void>;
    load?: typeof loadEraseTarget;
    /** The erase flag, read before EVERY page, so turning it off stops a run within one page. */
    isOn?: (appBlockId: string) => Promise<boolean>;
    maxPages?: number;
    pageSize?: number;
  }
): Promise<StorageEraseRun> {
  const store = deps.store ?? getDocStoreMaintenance();
  const load = deps.load ?? loadEraseTarget;
  const isOn = deps.isOn ?? isStorageEraseOn;
  const state: StorageEraseRun = { ...run, status: 'running' };
  const finish = async (status: StorageEraseStatus, lastError: string | null, done: boolean) => {
    state.status = status;
    state.lastError = lastError;
    await deps.persist(state, done);
    return state;
  };
  let ready: Extract<EraseTarget, { kind: 'ready' }> | undefined;
  for (let page = 0; page < (deps.maxPages ?? STORAGE_ERASE_MAX_PAGES); page++) {
    if (!(await isOn(state.appBlockId))) {
      return finish(
        'pending',
        'paused: erase is off for this app (app-blocks-storage-erase)',
        false
      );
    }
    // The target once per claim (a transient error or a lost claim ends this call, and the next
    // claim loads it again); the flag above, before every page.
    if (ready === undefined) {
      let target: EraseTarget;
      try {
        target = await load(state);
      } catch (err) {
        return finish(
          'pending',
          err instanceof Error ? err.message.slice(0, 500) : String(err),
          false
        );
      }
      if (target.kind === 'awaiting_approval') return finish('pending', state.lastError, false);
      if (target.kind === 'superseded') {
        return finish('superseded', 'the publish request was not approved', true);
      }
      if (target.kind === 'failed') return finish('failed', target.reason, true);
      ready = target;
    }
    const current = ready;

    // Skips of this page, by document: the store retries a document once on a lock timeout, and a
    // retried document must not count twice.
    const skips = new Map<string, { scopeUid: number; key: string; code: EraseSkipCode }>();
    let result;
    try {
      result = await store.migrateDocuments(
        state.appBlockId,
        current.collection,
        (data, stamp) => {
          if (!stamp) throw new Error('an erase run pages its documents stamped');
          const id = `${stamp.scopeUid}\u0000${stamp.key}`;
          skips.delete(id);
          return eraseFromDocument({
            data,
            stamp,
            paths: state.paths,
            migrations: current.majors.migrations,
            erasingMajor: current.erasingMajor,
            recordedAt: state.createdAt,
            onSkip: (code) => skips.set(id, { scopeUid: stamp.scopeUid, key: stamp.key, code }),
          });
        },
        { after: state.cursor, limit: deps.pageSize ?? STORAGE_ERASE_PAGE, stamped: true }
      );
    } catch (err) {
      const message = err instanceof Error ? err.message.slice(0, 500) : String(err);
      const transient =
        err instanceof DocStoreMigrationPendingError
          ? 'migration_pending'
          : TRANSIENT_STORE_CODES.find((code) => isDocStoreError(err, code));
      if (transient) return finish('pending', `${transient}: ${message}`, false);
      state.attempts += 1;
      const exhausted = state.attempts >= STORAGE_ERASE_MAX_ATTEMPTS;
      await finish(
        exhausted ? 'failed' : 'pending',
        exhausted ? `gave up after ${state.attempts} failed attempts: ${message}` : message,
        exhausted
      );
      if (exhausted) return state;
      throw err;
    }
    // A skipped document is also counted unchanged by the store (its transform returned null) or,
    // when another erased field was deleted from it, erased.
    const pageSkips = [...skips.values()];
    state.scanned += result.scanned;
    state.erased += result.migrated;
    state.unchanged += result.unchanged;
    state.skipped += pageSkips.length;
    state.failed += result.failed;
    state.failures = [...state.failures, ...pageSkips, ...result.failures].slice(
      0,
      FAILURE_SAMPLES_KEPT
    );
    state.cursor = result.next;
    state.attempts = 0;
    state.lastError = null;
    if (result.next === null) {
      return finish(
        state.failed > 0 || state.skipped > 0 ? 'completed_with_failures' : 'completed',
        null,
        true
      );
    }
    await deps.persist(state, false);
  }
  return finish('pending', null, false);
}

function toRun(r: Record<string, unknown>): StorageEraseRun {
  return {
    publishRequestId: r.publish_request_id as string,
    collection: r.collection as string,
    appBlockId: r.app_block_id as string,
    paths: Array.isArray(r.paths) ? (r.paths as string[]) : [],
    createdAt: new Date(r.created_at as string | Date),
    status: r.status as StorageEraseStatus,
    cursor: (r.cursor as MigrationCursor | null) ?? null,
    scanned: Number(r.scanned),
    erased: Number(r.erased),
    unchanged: Number(r.unchanged),
    skipped: Number(r.skipped),
    failed: Number(r.failed),
    failures: (r.failures as StorageEraseRun['failures']) ?? [],
    lastError: (r.last_error as string | null) ?? null,
    attempts: Number(r.attempts ?? 0),
    claimToken: (r.claim_token as string | null) ?? null,
  };
}

/**
 * Take a due run: pending, or running with a stale heartbeat, under the attempt cap. Due is checked
 * again here, not only in the sweep's read: a retried approve can move a run's `due_at` forward
 * between that read and this claim ({@link reserveStorageEraseRuns}).
 */
async function claim(
  publishRequestId: string,
  collection: string
): Promise<StorageEraseRun | null> {
  const token = randomUUID();
  const rows = (await raw().$queryRaw`
    UPDATE "app_storage_erase_runs"
    SET "status" = 'running',
        "claim_token" = ${token},
        "attempts" = CASE WHEN "status" = 'running' THEN "attempts" + 1 ELSE "attempts" END,
        "started_at" = COALESCE("started_at", CURRENT_TIMESTAMP),
        "heartbeat_at" = CURRENT_TIMESTAMP
    WHERE "publish_request_id" = ${publishRequestId} AND "collection" = ${collection}
      AND "due_at" <= CURRENT_TIMESTAMP
      AND "attempts" < ${STORAGE_ERASE_MAX_ATTEMPTS}::int
      AND ("status" = 'pending'
        OR ("status" = 'running' AND "heartbeat_at" < CURRENT_TIMESTAMP - ${STALE_INTERVAL}))
    RETURNING *
  `) as Record<string, unknown>[];
  return rows[0] ? toRun(rows[0]) : null;
}

/** Persist the run, only while this runner still holds the claim. */
async function save(run: StorageEraseRun, done: boolean): Promise<void> {
  const rows = (await raw().$queryRaw`
    UPDATE "app_storage_erase_runs"
    SET "status" = ${run.status},
        "cursor" = ${run.cursor === null ? null : JSON.stringify(run.cursor)}::jsonb,
        "scanned" = ${run.scanned}::int,
        "erased" = ${run.erased}::int,
        "unchanged" = ${run.unchanged}::int,
        "skipped" = ${run.skipped}::int,
        "failed" = ${run.failed}::int,
        "failures" = ${JSON.stringify(run.failures)}::jsonb,
        "last_error" = ${run.lastError},
        "attempts" = ${run.attempts}::int,
        "heartbeat_at" = CURRENT_TIMESTAMP,
        "finished_at" = CASE WHEN ${done}::boolean THEN CURRENT_TIMESTAMP ELSE NULL END
    WHERE "publish_request_id" = ${run.publishRequestId} AND "collection" = ${run.collection}
      AND "claim_token" = ${run.claimToken}
    RETURNING 1
  `) as unknown[];
  if (rows.length === 0) throw new StorageEraseClaimLost(run);
}

/**
 * The job's sweep: every DUE run that is pending, or running with a stale heartbeat, under the
 * attempt cap, least recently touched first. A run of an app erase is off for is not claimed: its
 * heartbeat is touched (a stale running one goes back to `pending`, its claim cleared), so it
 * rotates behind other apps' runs, and it is counted as `paused`. A missing table is nothing to do.
 */
export async function resumeStorageEraseRuns(
  opts: {
    limit?: number;
    checkIfCanceled?: () => void;
    isOn?: (appBlockId: string) => Promise<boolean>;
    /** The store and target loader each claimed run is advanced with (default: the real ones). */
    store?: Pick<DocStoreMaintenance, 'migrateDocuments'>;
    load?: typeof loadEraseTarget;
  } = {}
): Promise<{ advanced: number; paused: number; tableMissing: boolean }> {
  let rows: Record<string, unknown>[];
  try {
    // A run at the cap is never claimable again; one left open would read as still to do.
    await raw().$queryRaw`
      UPDATE "app_storage_erase_runs"
      SET "status" = 'failed', "finished_at" = CURRENT_TIMESTAMP,
          "last_error" = 'gave up: the run reached the attempt cap without finishing (its last error, if any, was: ' || COALESCE("last_error", 'none') || ')'
      WHERE "attempts" >= ${STORAGE_ERASE_MAX_ATTEMPTS}::int
        AND ("status" = 'pending'
          OR ("status" = 'running' AND "heartbeat_at" < CURRENT_TIMESTAMP - ${STALE_INTERVAL}))
      RETURNING 1
    `;
    rows = (await raw().$queryRaw`
      SELECT "publish_request_id", "collection", "app_block_id" FROM "app_storage_erase_runs"
      WHERE "due_at" <= CURRENT_TIMESTAMP
        AND "attempts" < ${STORAGE_ERASE_MAX_ATTEMPTS}::int
        AND ("status" = 'pending'
          OR ("status" = 'running' AND "heartbeat_at" < CURRENT_TIMESTAMP - ${STALE_INTERVAL}))
      ORDER BY "heartbeat_at" NULLS FIRST, "due_at"
      LIMIT ${opts.limit ?? STORAGE_ERASE_JOB_BATCH}::int
    `) as Record<string, unknown>[];
  } catch (err) {
    if (isEraseTableMissing(err)) return { advanced: 0, paused: 0, tableMissing: true };
    throw err;
  }
  const isOn = opts.isOn ?? isStorageEraseOn;
  const advance = (run: StorageEraseRun) =>
    advanceStorageEraseRun(run, { persist: save, store: opts.store, load: opts.load, isOn });
  let advanced = 0;
  let paused = 0;
  for (const r of rows) {
    opts.checkIfCanceled?.();
    const publishRequestId = r.publish_request_id as string;
    const collection = r.collection as string;
    const appBlockId = r.app_block_id as string;
    try {
      if (!(await isOn(appBlockId))) {
        await raw().$queryRaw`
          UPDATE "app_storage_erase_runs"
          SET "status" = 'pending',
              "claim_token" = CASE WHEN "status" = 'running' THEN NULL ELSE "claim_token" END,
              "heartbeat_at" = CURRENT_TIMESTAMP
          WHERE "publish_request_id" = ${publishRequestId} AND "collection" = ${collection}
            AND ("status" = 'pending'
              OR ("status" = 'running' AND "heartbeat_at" < CURRENT_TIMESTAMP - ${STALE_INTERVAL}))
          RETURNING 1
        `;
        paused += 1;
        continue;
      }
      const run = await claim(publishRequestId, collection);
      if (!run) continue;
      const left = await advance(run);
      advanced += 1;
      log('info', {
        publishRequestId,
        collection,
        appBlockId,
        status: left.status,
        scanned: left.scanned,
        erased: left.erased,
        unchanged: left.unchanged,
        skipped: left.skipped,
        failed: left.failed,
        failures: left.failures,
        lastError: left.lastError,
      });
    } catch (err) {
      log(err instanceof StorageEraseClaimLost ? 'info' : 'error', {
        publishRequestId,
        collection,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { advanced, paused, tableMissing: false };
}
