// App Blocks document store — the MODERATOR takedown surface: a cross-app queue of
// reported shared documents, a read of one document, hide / unhide, and hard delete.
// Served by `apps.mod.docStore.*` (`apps-mod-doc-store.router.ts`, session
// `moderatorProcedure`); no block-token route reaches it.
//
// HOW A CROSS-APP ACTION WORKS UNDER THE STORE'S RLS. The store connects as a
// least-privilege role that row-level security binds, and every transaction is bound to
// ONE (app, namespace). So nothing here spans apps in SQL: the queue enumerates the
// on-platform apps from the main database and asks the store once per app for its first
// `MOD_QUEUE_PER_APP` reported documents, each in its own transaction bound to that app,
// then merges and sorts them in TypeScript and keeps the first `MOD_QUEUE_MAX`. There is
// no paging: when any app or the total was cut off the result says `truncated`. A hide
// or delete names exactly one app and runs in that app's transaction, so it cannot touch
// another app's rows — the module's `$1`/`$2` predicates and RLS each refuse it
// independently. The cost is one transaction per app per queue read (bounded by
// `MOD_APP_CONCURRENCY` at a time, each under a statement timeout); the per-app fan-out is `readEachApp`
// (`doc-store-per-app.ts`), shared with the owner storage-usage read.
//
// Only the production namespace is moderated. `dev:<uid>` namespaces are a developer's
// own sandbox, and `rev:` namespaces belong to a pending review.
//
// AUDIT. Every hide, unhide and delete writes an `AppListingModerationEvent` BEFORE it
// changes anything — the same rail and the same order as the per-user storage purge
// (`user-storage-purge.service.ts`): a missing audit row means the action did not run,
// never that it ran unrecorded. The row records a content fingerprint (md5 + size),
// never the document's data. `after` is stamped once the store call returns.
//
// Reading a document is not audited: a shared document is readable by every viewer of
// the app, so a moderator reading it reads nothing private.
//
// PER-APP BROWSE ("Moderate this app" in the app chrome → `/apps/review?tab=storage-reports&
// view=app`): `listAppStorageDocs` pages one collection of one app's shared documents, most
// recently updated first, reported or not; `bulkHideByAuthor` hides one author's visible
// documents in that collection, each through the same audited hide as a single hide;
// `listAppStorageModActions` reads the audit rows above back as the app's action log (who hid,
// unhid, dismissed or deleted what), so a deleted document's history outlives it. Each names
// exactly one app, like a single action. The collection is required, so every browse read is an
// index range (`doc_updated_idx`), never a sort of the whole app.
//
// DB SAFETY: the queue reads at most `DOC_STORE_APP_CONCURRENCY` apps at once, each under a
// statement timeout, within `MOD_QUEUE_DEADLINE_MS` overall (`doc-store-per-app.ts`); the browse
// and the bulk hide's listing run under the same statement timeout.
import { REMIX_STATUSES } from '~/shared/remix-apps/row.schema';
import type { Prisma } from '@prisma/client';
import { dbRead, dbWrite } from '~/server/db/client';
import type {
  ModBrowseCursor,
  ModeratedDoc,
  ModeratedDocStatus,
  ReportedDocRow,
} from '~/server/services/apps/doc-store';
import { PUBLISHED_NS } from '~/server/services/apps/doc-store';
import { declaredCollections } from '~/server/services/apps/doc-store-declared';
import { getDocStoreModeration } from '~/server/services/apps/doc-store-moderation.instance';
import {
  DOC_STORE_APP_CONCURRENCY,
  DOC_STORE_APP_STATEMENT_TIMEOUT_MS,
  readEachApp,
} from '~/server/services/apps/doc-store-per-app';
import { DocStoreError, isDocStoreError } from '~/server/services/apps/doc-store.types';
import { syncStoreItem } from '~/server/services/blocks/app-sub-listing-sync';
import { newAppListingModerationEventId } from '~/server/utils/app-block-ids';

/** The namespace moderators act in. */
export const MOD_NS = PUBLISHED_NS;

/** Per-app store transactions in flight at once while building the queue. */
export const MOD_APP_CONCURRENCY = DOC_STORE_APP_CONCURRENCY;
/** Reported documents read from each app. */
export const MOD_QUEUE_PER_APP = 50;
/** Reported documents returned in total. */
export const MOD_QUEUE_MAX = 200;
/**
 * The report queue's whole cross-app read: apps whose read has not started by then are not read
 * (counted in `failedApps`, and the result is `truncated`). Each per-app read is also bounded by
 * its statement timeout (`DOC_STORE_APP_STATEMENT_TIMEOUT_MS`).
 */
export const MOD_QUEUE_DEADLINE_MS = 20_000;

export const DOC_STORE_MOD_ACTIONS = {
  hide: 'storage-doc-hide',
  unhide: 'storage-doc-unhide',
  delete: 'storage-doc-delete',
  dismiss: 'storage-doc-dismiss',
  release: 'storage-doc-release',
} as const;

export class DocStoreModerationError extends Error {
  constructor(readonly kind: 'app_not_found' | 'doc_not_found' | 'version_conflict') {
    super(kind);
    this.name = 'DocStoreModerationError';
  }
}

type AppIdentity = { appBlockId: string; slug: string; appListingId: string | null };

const blockSelect = {
  id: true,
  blockId: true,
  appListing: { select: { id: true, slug: true } },
} as const;

function toIdentity(b: {
  id: string;
  blockId: string;
  appListing: { id: string; slug: string } | null;
}): AppIdentity {
  // For an on-site listing `AppListing.slug` IS `AppBlock.blockId`; the fallback covers
  // a block with no listing row.
  return {
    appBlockId: b.id,
    slug: b.appListing?.slug ?? b.blockId,
    appListingId: b.appListing?.id ?? null,
  };
}

async function resolveApp(appBlockId: string): Promise<AppIdentity> {
  const block = await dbRead.appBlock.findUnique({
    where: { id: appBlockId },
    select: blockSelect,
  });
  if (!block) throw new DocStoreModerationError('app_not_found');
  return toIdentity(block);
}

/** Every on-platform app (an off-site listing has no storage), in a stable order. */
async function allApps(): Promise<AppIdentity[]> {
  const blocks = await dbRead.appBlock.findMany({
    where: { externalUrl: null, status: { notIn: REMIX_STATUSES } },
    select: blockSelect,
    orderBy: { id: 'asc' },
  });
  return blocks.map(toIdentity);
}

/**
 * The queue order across apps — most reports, then most recently updated, then app,
 * collection and key — the same order each app's rows arrive in (`MOD_QUEUE_ORDER`).
 */
function compareQueue(
  a: { appId: string; row: ReportedDocRow },
  b: { appId: string; row: ReportedDocRow }
): number {
  if (a.row.reports !== b.row.reports) return b.row.reports - a.row.reports;
  const t = b.row.updatedAt.getTime() - a.row.updatedAt.getTime();
  if (t !== 0) return t;
  for (const [x, y] of [
    [a.appId, b.appId],
    [a.row.collection, b.row.collection],
    [a.row.key, b.row.key],
  ]) {
    if (x !== y) return x > y ? -1 : 1;
  }
  return 0;
}

async function usernames(ids: (number | null)[]): Promise<Map<number, string | null>> {
  const unique = [...new Set(ids.filter((id): id is number => id !== null))];
  if (unique.length === 0) return new Map();
  const users = await dbRead.user.findMany({
    where: { id: { in: unique } },
    select: { id: true, username: true },
  });
  return new Map(users.map((u) => [u.id, u.username]));
}

export type ReportedDocItem = {
  appBlockId: string;
  appSlug: string;
  collection: string;
  key: string;
  reports: number;
  createdAt: Date;
  updatedAt: Date;
  author: { kind: ReportedDocRow['authorKind']; userId: number | null; username: string | null };
  hidden: { at: Date; byUserId: number | null; byUsername: string | null } | null;
  sizeBytes: number;
  version: number;
  /** Pass back on an action so it refuses if the document changed since this row was read. */
  revision: number;
};

/**
 * Documents with open reports across every app, most reported first. Not paged: at most
 * `MOD_QUEUE_PER_APP` per app and `MOD_QUEUE_MAX` in total; `truncated` says either cap cut
 * something off. An app whose read fails (a statement timeout included) is skipped and counted
 * in `failedApps` (and logged), so one bad app never hides every other app's reports. The whole
 * read has `MOD_QUEUE_DEADLINE_MS`: apps not started by then are not read, are counted in
 * `failedApps`, and make the result `truncated`. `storage_disabled` is not per-app and
 * propagates.
 */
export async function listReportedDocs(input: {
  status: ModeratedDocStatus;
}): Promise<{ items: ReportedDocItem[]; truncated: boolean; failedApps: number }> {
  const apps = await allApps();
  const mod = getDocStoreModeration();
  const reads = await readEachApp(
    apps,
    // One more than kept, to know whether this app was cut off.
    (app, opts) =>
      mod.listReported(app.appBlockId, MOD_NS, {
        status: input.status,
        limit: MOD_QUEUE_PER_APP + 1,
        statementTimeoutMs: opts.statementTimeoutMs,
      }),
    'doc_store_mod_queue_app_failed',
    { deadlineAt: Date.now() + MOD_QUEUE_DEADLINE_MS }
  );
  const perApp = reads.map((r) =>
    r.ok
      ? {
          failed: false,
          cut: r.value.length > MOD_QUEUE_PER_APP,
          rows: r.value
            .slice(0, MOD_QUEUE_PER_APP)
            .map((row) => ({ app: r.app, appId: r.app.appBlockId, row })),
        }
      : { failed: true, cut: r.skipped === 'deadline', rows: [] }
  );
  const merged = perApp.flatMap((p) => p.rows).sort(compareQueue);
  const page = merged.slice(0, MOD_QUEUE_MAX);
  const names = await usernames(page.flatMap(({ row }) => [row.authorUid, row.hiddenBy]));
  return {
    items: page.map(({ app, row }) => ({
      appBlockId: app.appBlockId,
      appSlug: app.slug,
      collection: row.collection,
      key: row.key,
      reports: row.reports,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      author: {
        kind: row.authorKind,
        userId: row.authorUid,
        username: row.authorUid === null ? null : names.get(row.authorUid) ?? null,
      },
      hidden: row.hiddenAt
        ? {
            at: row.hiddenAt,
            byUserId: row.hiddenBy,
            byUsername: row.hiddenBy === null ? null : names.get(row.hiddenBy) ?? null,
          }
        : null,
      sizeBytes: row.sizeBytes,
      version: row.version,
      revision: row.revision,
    })),
    truncated: merged.length > MOD_QUEUE_MAX || perApp.some((p) => p.cut),
    failedApps: perApp.filter((p) => p.failed).length,
  };
}

export type ModeratedDocView = Omit<ModeratedDoc, 'authorUid' | 'hiddenAt' | 'hiddenBy'> & {
  appBlockId: string;
  appSlug: string;
  author: ReportedDocItem['author'];
  hidden: ReportedDocItem['hidden'];
};

async function readDoc(app: AppIdentity, collection: string, key: string): Promise<ModeratedDoc> {
  const doc = await getDocStoreModeration().get(app.appBlockId, MOD_NS, collection, key);
  if (!doc) throw new DocStoreModerationError('doc_not_found');
  return doc;
}

/** One shared document, hidden or not, including its data. */
export async function getModeratedDoc(input: {
  appBlockId: string;
  collection: string;
  key: string;
}): Promise<ModeratedDocView> {
  const app = await resolveApp(input.appBlockId);
  const { authorUid, hiddenAt, hiddenBy, ...doc } = await readDoc(app, input.collection, input.key);
  const names = await usernames([authorUid, hiddenBy]);
  return {
    ...doc,
    appBlockId: app.appBlockId,
    appSlug: app.slug,
    author: {
      kind: doc.authorKind,
      userId: authorUid,
      username: authorUid === null ? null : names.get(authorUid) ?? null,
    },
    hidden: hiddenAt
      ? {
          at: hiddenAt,
          byUserId: hiddenBy,
          byUsername: hiddenBy === null ? null : names.get(hiddenBy) ?? null,
        }
      : null,
  };
}

/**
 * The shared collections one app's approved manifest declares: what the browse offers to pick
 * from (it reads one collection at a time). A main-database read; no store transaction. A
 * manifest that does not parse lists none, and the moderator can still type a name.
 */
export async function listAppStorageCollections(input: { appBlockId: string }): Promise<{
  app: { appBlockId: string; slug: string };
  collections: string[];
}> {
  const app = await resolveApp(input.appBlockId);
  const block = await dbRead.appBlock.findUnique({
    where: { id: app.appBlockId },
    select: { manifest: true },
  });
  let collections: string[] = [];
  try {
    collections = [...declaredCollections(app.appBlockId, block?.manifest ?? null)]
      .filter(([, decl]) => decl.visibility === 'shared')
      .map(([name]) => name)
      .sort();
  } catch (err) {
    if (!isDocStoreError(err)) throw err;
  }
  return { app: { appBlockId: app.appBlockId, slug: app.slug }, collections };
}

/** Documents per browse page. */
export const MOD_BROWSE_PAGE = 50;
/**
 * Documents one bulk hide acts on, at most. Each is its own audited action (one audit row, one
 * store transaction, one card sync), so the bound keeps one request short; `more` says to run it
 * again, which picks up where it left off because hidden documents are no longer listed.
 */
export const MOD_BULK_HIDE_MAX = 50;

/** The browse's filter: every document, or hidden ones only. */
export type AppStorageBrowseStatus = 'all' | 'hidden';

export type AppStorageBrowseItem = Omit<ReportedDocItem, 'appBlockId' | 'appSlug'>;

function encodeCursor(c: ModBrowseCursor): string {
  return Buffer.from(JSON.stringify([c.updatedAt, c.key]), 'utf8').toString('base64url');
}

/** A malformed cursor is the store's `invalid_request` (BAD_REQUEST), like any bad filter. */
function decodeCursor(cursor: string): ModBrowseCursor {
  try {
    const v: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (Array.isArray(v) && v.length === 2 && v.every((x) => typeof x === 'string')) {
      return { updatedAt: v[0], key: v[1] };
    }
  } catch {
    // falls through to the refusal
  }
  throw new DocStoreError('invalid_request', 'invalid cursor');
}

/**
 * The per-app browse ("Moderate this app"): one collection of one app's shared documents in the
 * moderated namespace, most recently updated first, reported or not; `status` is every document
 * (hidden ones included) or hidden ones only. `MOD_BROWSE_PAGE` per page, cursor-paged:
 * `nextCursor` is null on the last page. One store transaction, bound to that app, under the
 * per-app statement timeout.
 */
export async function listAppStorageDocs(input: {
  appBlockId: string;
  collection: string;
  authorUid?: number;
  status: AppStorageBrowseStatus;
  cursor?: string;
}): Promise<{
  app: { appBlockId: string; slug: string };
  items: AppStorageBrowseItem[];
  nextCursor: string | null;
}> {
  const app = await resolveApp(input.appBlockId);
  const rows = await getDocStoreModeration().listByApp(app.appBlockId, MOD_NS, {
    collection: input.collection,
    authorUid: input.authorUid,
    status: input.status,
    // One more than shown, to know whether there is a next page.
    limit: MOD_BROWSE_PAGE + 1,
    after: input.cursor === undefined ? undefined : decodeCursor(input.cursor),
    statementTimeoutMs: DOC_STORE_APP_STATEMENT_TIMEOUT_MS,
  });
  const page = rows.slice(0, MOD_BROWSE_PAGE);
  const names = await usernames(page.flatMap((r) => [r.authorUid, r.hiddenBy]));
  return {
    app: { appBlockId: app.appBlockId, slug: app.slug },
    items: page.map((row) => ({
      collection: row.collection,
      key: row.key,
      reports: row.reports,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      author: {
        kind: row.authorKind,
        userId: row.authorUid,
        username: row.authorUid === null ? null : names.get(row.authorUid) ?? null,
      },
      hidden: row.hiddenAt
        ? {
            at: row.hiddenAt,
            byUserId: row.hiddenBy,
            byUsername: row.hiddenBy === null ? null : names.get(row.hiddenBy) ?? null,
          }
        : null,
      sizeBytes: row.sizeBytes,
      version: row.version,
      revision: row.revision,
    })),
    nextCursor: rows.length > MOD_BROWSE_PAGE ? encodeCursor(page[page.length - 1].cursor) : null,
  };
}

/**
 * Hide every visible shared document one user authored in one collection of one app: a spam
 * wave in one click. Each document goes through the same audited hide as a single hide (one
 * `storage-doc-hide` audit row each, written first, with the moderator's reason and a
 * `bulkByAuthor` marker in its snapshot; its store card hidden), so the audit trail reads exactly
 * as if they had been hidden one by one. At most `MOD_BULK_HIDE_MAX` per call; `more` says
 * documents remain. Idempotent: hidden documents are not listed, so a repeat hides only what is
 * still visible, and returns 0 when nothing is. A document deleted or changed between the list
 * and its hide is skipped (`skipped`), never hidden unseen by the audit.
 */
export async function bulkHideByAuthor(input: {
  actorUserId: number;
  appBlockId: string;
  authorUid: number;
  collection: string;
  reason: string;
}): Promise<{ hidden: number; skipped: number; more: boolean }> {
  const app = await resolveApp(input.appBlockId);
  const rows = await getDocStoreModeration().listByApp(app.appBlockId, MOD_NS, {
    collection: input.collection,
    authorUid: input.authorUid,
    status: 'visible',
    limit: MOD_BULK_HIDE_MAX + 1,
    statementTimeoutMs: DOC_STORE_APP_STATEMENT_TIMEOUT_MS,
  });
  let hidden = 0;
  let skipped = 0;
  for (const row of rows.slice(0, MOD_BULK_HIDE_MAX)) {
    try {
      const out = await hideOne({
        actorUserId: input.actorUserId,
        app,
        collection: row.collection,
        key: row.key,
        reason: input.reason,
        bulkByAuthor: input.authorUid,
        // The revision listed as this author's: a document changed, or deleted and re-created
        // (possibly by someone else), since is refused (`version_conflict`) and skipped.
        expectedRevision: row.revision,
      });
      if (out.changed) hidden += 1;
      else skipped += 1;
    } catch (err) {
      if (err instanceof DocStoreModerationError && err.kind !== 'app_not_found') {
        skipped += 1;
        continue;
      }
      throw err;
    }
  }
  return { hidden, skipped, more: rows.length > MOD_BULK_HIDE_MAX };
}

/** The audit actions the per-app action log reads. */
const DOC_STORE_AUDIT_ACTIONS = Object.values(DOC_STORE_MOD_ACTIONS);

export type AppStorageModActionItem = {
  id: string;
  action: ModAction;
  createdAt: Date;
  actor: { userId: number | null; username: string | null };
  reason: string | null;
  collection: string | null;
  key: string | null;
  authorUserId: number | null;
  /** Set when the action was one of a bulk hide of this author's documents. */
  bulkByAuthor: number | null;
  /** `applied`, `failed`, `unknown`, or null while the outcome was never stamped. */
  outcome: string | null;
};

const ACTION_BY_AUDIT = new Map(
  Object.entries(DOC_STORE_MOD_ACTIONS).map(([k, v]) => [v, k as ModAction])
);

const jsonObject = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const strOrNull = (v: unknown) => (typeof v === 'string' ? v : null);
const intOrNull = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null);

/**
 * The moderation history of one app's shared documents (or of one document), newest first:
 * who hid, unhid, dismissed or DELETED what, and why. Read from the audit rows every action
 * already writes (`AppListingModerationEvent`), so a deleted document's history outlives it.
 * Cursor-paged by event id.
 */
export async function listAppStorageModActions(input: {
  appBlockId: string;
  collection?: string;
  key?: string;
  cursor?: string;
  limit: number;
}): Promise<{ items: AppStorageModActionItem[]; nextCursor: string | null }> {
  const app = await resolveApp(input.appBlockId);
  const limit = Math.min(Math.max(1, Math.trunc(input.limit)), 50);
  const jsonEq = (field: string, value: string) => ({
    before: { path: [field], equals: value },
  });
  const rows = await dbRead.appListingModerationEvent.findMany({
    where: {
      // The listing id, when there is one, keeps the read on the per-listing index; the
      // snapshot's app id is what binds every row to THIS app either way.
      ...(app.appListingId ? { appListingId: app.appListingId } : { slug: app.slug }),
      action: { in: DOC_STORE_AUDIT_ACTIONS },
      AND: [
        jsonEq('appBlockId', app.appBlockId),
        ...(input.collection !== undefined ? [jsonEq('collection', input.collection)] : []),
        ...(input.key !== undefined ? [jsonEq('key', input.key)] : []),
      ],
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: limit + 1,
    ...(input.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
    select: {
      id: true,
      action: true,
      createdAt: true,
      actorUserId: true,
      reason: true,
      before: true,
      after: true,
    },
  });
  const page = rows.slice(0, limit);
  const names = await usernames(page.map((r) => r.actorUserId));
  return {
    items: page.flatMap((r) => {
      const action = ACTION_BY_AUDIT.get(r.action as (typeof DOC_STORE_AUDIT_ACTIONS)[number]);
      if (!action) return [];
      const before = jsonObject(r.before);
      const after = jsonObject(r.after);
      return [
        {
          id: r.id,
          action,
          createdAt: r.createdAt,
          actor: {
            userId: r.actorUserId,
            username: r.actorUserId === null ? null : names.get(r.actorUserId) ?? null,
          },
          reason: r.reason,
          collection: strOrNull(before.collection),
          key: strOrNull(before.key),
          authorUserId: intOrNull(before.authorUserId),
          bulkByAuthor: intOrNull(before.bulkByAuthor),
          outcome: strOrNull(after.outcome),
        },
      ];
    }),
    nextCursor: rows.length > limit ? page[page.length - 1].id : null,
  };
}

type ModAction = keyof typeof DOC_STORE_MOD_ACTIONS;

/**
 * Audit row first, then the store call, then the outcome stamp. A store refusal
 * (`DocStoreError`, raised inside the transaction before COMMIT) is recorded as
 * `failed`; any other error as `unknown`, because it may have struck after COMMIT.
 *
 * The action is bound to the snapshot's revision (and to `expectedRevision`, the revision
 * the moderator saw, when given): the store refuses under its row lock if the document changed,
 * so what the audit row describes is exactly what was hidden or deleted.
 */
async function audited<T extends Record<string, unknown>>(
  args: {
    action: ModAction;
    actorUserId: number;
    reason: string;
    app: AppIdentity;
    collection: string;
    key: string;
    expectedRevision?: number;
    /** Set when this action is one of a bulk hide of that author's documents. */
    bulkByAuthor?: number;
  },
  run: (ifRevision: number) => Promise<T>,
  /** Awaited once the action has applied, with the snapshot it acted on. */
  applied?: (before: ModeratedDoc) => Promise<void>
): Promise<T & { auditEventId: string }> {
  const { app, collection, key } = args;
  // The snapshot is what the moderator acted on; a missing or changed document refuses the
  // action before any audit row exists.
  const before = await readDoc(app, collection, key);
  if (args.expectedRevision !== undefined && args.expectedRevision !== before.revision) {
    throw new DocStoreModerationError('version_conflict');
  }
  const id = newAppListingModerationEventId();
  await dbWrite.appListingModerationEvent.create({
    data: {
      id,
      appListingId: app.appListingId,
      slug: app.slug,
      action: DOC_STORE_MOD_ACTIONS[args.action],
      actorUserId: args.actorUserId,
      reason: args.reason,
      detail:
        `${args.action} shared document ${collection}/${key} in ${app.slug}` +
        (args.bulkByAuthor === undefined ? '' : ` (bulk hide of user ${args.bulkByAuthor})`),
      before: {
        appBlockId: app.appBlockId,
        ns: MOD_NS,
        collection,
        key,
        authorKind: before.authorKind,
        authorUserId: before.authorUid,
        // Open reports (after any dismissal) and every report ever filed.
        reports: before.reports,
        reportsTotal: before.reportsTotal,
        hiddenAt: before.hiddenAt?.toISOString() ?? null,
        hiddenBy: before.hiddenBy,
        version: before.version,
        revision: before.revision,
        sizeBytes: before.sizeBytes,
        dataMd5: before.dataMd5,
        reportsDismissedAt: before.reportsDismissedAt?.toISOString() ?? null,
        ...(args.bulkByAuthor === undefined ? {} : { bulkByAuthor: args.bulkByAuthor }),
      } as Prisma.InputJsonValue,
    },
  });
  let result: T;
  try {
    result = await run(before.revision);
  } catch (err) {
    await dbWrite.appListingModerationEvent
      .update({
        where: { id },
        data: {
          after: {
            outcome: isDocStoreError(err) ? 'failed' : 'unknown',
            error: err instanceof Error ? err.message : String(err),
            failedAt: new Date().toISOString(),
          } as Prisma.InputJsonValue,
        },
      })
      .catch(() => undefined);
    if (isDocStoreError(err, 'not_found')) throw new DocStoreModerationError('doc_not_found');
    if (isDocStoreError(err, 'version_conflict')) {
      throw new DocStoreModerationError('version_conflict');
    }
    throw err;
  }
  // Best-effort: the action has happened; failing here would report that it had not.
  await dbWrite.appListingModerationEvent
    .update({
      where: { id },
      data: {
        after: {
          outcome: 'applied',
          ...result,
          completedAt: new Date().toISOString(),
        } as Prisma.InputJsonValue,
      },
    })
    .catch(() => undefined);
  await applied?.(before);
  return { ...result, auditEventId: id };
}

/** Hide or unhide one shared document (reversible). */
export async function setModeratedDocHidden(input: {
  actorUserId: number;
  appBlockId: string;
  collection: string;
  key: string;
  hidden: boolean;
  reason: string;
  revision?: number;
}) {
  const app = await resolveApp(input.appBlockId);
  if (input.hidden) return hideOne({ ...input, app, expectedRevision: input.revision });
  // Unhide leaves the card as it is: a moderator restores it from the store queue, which
  // re-checks that the item is live.
  return audited(
    { ...input, app, action: 'unhide', expectedRevision: input.revision },
    async (ifRevision) =>
      getDocStoreModeration().setHidden(
        app.appBlockId,
        MOD_NS,
        input.collection,
        input.key,
        false,
        input.actorUserId,
        { ifRevision }
      )
  );
}

/** The one audited hide: a single hide and every document of a bulk hide run it. */
function hideOne(args: {
  actorUserId: number;
  app: AppIdentity;
  collection: string;
  key: string;
  reason: string;
  expectedRevision?: number;
  bulkByAuthor?: number;
}) {
  const { app } = args;
  return audited(
    { ...args, action: 'hide' },
    async (ifRevision) =>
      getDocStoreModeration().setHidden(
        app.appBlockId,
        MOD_NS,
        args.collection,
        args.key,
        true,
        args.actorUserId,
        { ifRevision }
      ),
    (before) => hideStoreCard(app.appBlockId, before, args.actorUserId)
  );
}

/** Hard-delete one shared document (irreversible). */
export async function deleteModeratedDoc(input: {
  actorUserId: number;
  appBlockId: string;
  collection: string;
  key: string;
  reason: string;
  revision?: number;
}) {
  const app = await resolveApp(input.appBlockId);
  return audited(
    { ...input, app, action: 'delete', expectedRevision: input.revision },
    async (ifRevision) =>
      getDocStoreModeration().delete(
        app.appBlockId,
        MOD_NS,
        input.collection,
        input.key,
        input.actorUserId,
        { ifRevision }
      ),
    (before) => hideStoreCard(app.appBlockId, before, input.actorUserId)
  );
}

/**
 * Hides the card of the item the document is: its author's card for the key, also when the
 * document was already hidden. The same key in another collection may be another author's
 * item, so the author is part of the match; a document no user authored backs no card.
 */
async function hideStoreCard(
  appBlockId: string,
  doc: ModeratedDoc,
  moderatorId: number
): Promise<void> {
  if (doc.authorKind !== 'user' || doc.authorUid == null) return;
  await syncStoreItem({
    appBlockId,
    itemKey: doc.key,
    change: 'hidden',
    authorUserId: doc.authorUid,
    moderatorId,
  });
}

/** Dismiss the open reports on a document reviewed and kept; later reports re-open it. */
export async function dismissModeratedDocReports(input: {
  actorUserId: number;
  appBlockId: string;
  collection: string;
  key: string;
  reason: string;
  revision?: number;
}) {
  const app = await resolveApp(input.appBlockId);
  return audited(
    { ...input, app, action: 'dismiss', expectedRevision: input.revision },
    async (ifRevision) =>
      getDocStoreModeration().dismissReports(app.appBlockId, MOD_NS, input.collection, input.key, {
        ifRevision,
      })
  );
}

/** The keys a moderator deleted in one app, newest first, with who authored and closed each. */
export async function listClosedDocKeys(input: { appBlockId: string }) {
  const app = await resolveApp(input.appBlockId);
  const rows = await getDocStoreModeration().listClosed(app.appBlockId, MOD_NS, {
    limit: MOD_QUEUE_PER_APP + 1,
  });
  const page = rows.slice(0, MOD_QUEUE_PER_APP);
  const names = await usernames(page.flatMap((r) => [r.authorUid, r.closedBy]));
  return {
    appBlockId: app.appBlockId,
    appSlug: app.slug,
    truncated: rows.length > MOD_QUEUE_PER_APP,
    items: page.map((r) => ({
      collection: r.collection,
      key: r.key,
      closedAt: r.closedAt,
      closedBy: { userId: r.closedBy, username: names.get(r.closedBy) ?? null },
      author: {
        userId: r.authorUid,
        username: r.authorUid === null ? null : names.get(r.authorUid) ?? null,
      },
    })),
  };
}

/**
 * Reopen a key a moderator deleted, so the app can create it again. Audited like the other
 * actions: the row is written first, and a key that is not closed is refused (`doc_not_found`).
 */
export async function releaseClosedDocKey(input: {
  actorUserId: number;
  appBlockId: string;
  collection: string;
  key: string;
  reason: string;
}) {
  const app = await resolveApp(input.appBlockId);
  const { collection, key } = input;
  const id = newAppListingModerationEventId();
  await dbWrite.appListingModerationEvent.create({
    data: {
      id,
      appListingId: app.appListingId,
      slug: app.slug,
      action: DOC_STORE_MOD_ACTIONS.release,
      actorUserId: input.actorUserId,
      reason: input.reason,
      detail: `release shared document key ${collection}/${key} in ${app.slug}`,
      before: { appBlockId: app.appBlockId, ns: MOD_NS, collection, key } as Prisma.InputJsonValue,
    },
  });
  let released;
  try {
    released = await getDocStoreModeration().release(app.appBlockId, MOD_NS, collection, key);
  } catch (err) {
    await dbWrite.appListingModerationEvent
      .update({
        where: { id },
        data: {
          after: {
            outcome: isDocStoreError(err) ? 'failed' : 'unknown',
            error: err instanceof Error ? err.message : String(err),
            failedAt: new Date().toISOString(),
          } as Prisma.InputJsonValue,
        },
      })
      .catch(() => undefined);
    if (isDocStoreError(err, 'not_found')) throw new DocStoreModerationError('doc_not_found');
    throw err;
  }
  const after = {
    outcome: 'applied',
    closedAt: released.closedAt.toISOString(),
    closedBy: released.closedBy,
    authorUserId: released.authorUid,
    completedAt: new Date().toISOString(),
  };
  // Best-effort: the key is open; failing here would report that it was not.
  await dbWrite.appListingModerationEvent
    .update({ where: { id }, data: { after: after as Prisma.InputJsonValue } })
    .catch(() => undefined);
  return { released: true as const, auditEventId: id };
}
