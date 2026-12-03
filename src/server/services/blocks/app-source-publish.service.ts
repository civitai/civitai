/**
 * Publish an app's SOURCE (`civitai-apps-src/<slug>`, `app-source-repo.service`) as a read-only
 * source view on this site (`/apps/source/<slug>`, `app-source-view.service`), linked as its store
 * listing's Source; or unpublish it. Opt-in per app: only its owner publishes, the owner or a
 * moderator unpublishes.
 *
 * The git repo itself is never made public and nothing here writes to the git host: publishing
 * PINS one commit (the head of `main` at that moment) in a {@link SourcePublication} record, and
 * the view serves that commit's files only (no history, no other branch). Publishing again re-pins
 * the current head. Before any pin, the secret scan (`source-repo-secret-scan.ts`) reads every
 * file of that commit, all of what the view would serve, and refuses on a finding.
 *
 * The record lives in `KeyValue` (`app-source-publish:<listingId>`), so the feature needs no
 * migration. Every publish, unpublish and takedown lift is logged (`app-source-publish`) with the
 * listing and the actor, refusals included (`refused`, with the refusal's code and message).
 */

import { TRPCError } from '@trpc/server';
import type * as ForgejoService from '~/server/services/blocks/forgejo.service';
import { dbRead, dbWrite } from '~/server/db/client';
import { logToAxiom } from '~/server/logging/client';
import {
  platformSourceRepoUrl,
  validateRepositoryUrl,
} from '~/server/schema/blocks/external-app.schema';
import {
  assertSourceRepoWritable,
  readListingSourceRepoUrl,
} from '~/server/services/blocks/app-listing-source-repo.service';
import {
  isMissingTableError,
  resolveListingAccess,
} from '~/server/services/blocks/app-access.service';
import {
  SOURCE_MAIN_BRANCH,
  SOURCE_MAX_TOTAL_BYTES,
} from '~/server/services/blocks/app-source-repo.plan';
import {
  readSourceRepo,
  sourceRepoGoverningBlockId,
  withSourceRepoLock,
} from '~/server/services/blocks/app-source-repo.service';
import { FORGEJO_SOURCE_ORG } from '~/server/services/blocks/forgejo-orgs';
import { platformSourceRepoFor } from '~/server/services/blocks/platform-source-link';
import {
  scanFiles,
  secretScanRefusalMessage,
  type SecretFinding,
} from '~/server/services/blocks/source-repo-secret-scan';

export type SourcePublishActor = { id: number; isModerator: boolean; bannedAt?: Date | null };

/** What publishing pinned: the source view serves `sha` of the app `slug`, nothing else. */
export type SourcePublication = {
  slug: string;
  sha: string;
  publishedAt: string;
  publishedByUserId: number;
};

/** Bounds on one scan. Past the size the publish is refused, never partly scanned. */
export const SOURCE_SCAN_LIMITS = {
  /** The commit's files, in bytes, as its tree reports them: the most a source repo commit holds. */
  maxBytes: SOURCE_MAX_TOTAL_BYTES,
  /** Blobs read at once. */
  concurrency: 8,
} as const;

export const NO_SOURCE_REPO_MESSAGE =
  'This app has no source repository on Civitai to publish. One is made when App Assistant saves the app or when it is forked.';
export const SOURCE_PUBLISH_NOT_LIVE_MESSAGE =
  'The source can be made public once the app is approved and live in the App Store.';
export const SOURCE_PUBLISH_FORBIDDEN_MESSAGE = "Only the app's owner can make its source public.";
export const SOURCE_UNPUBLISH_FORBIDDEN_MESSAGE =
  "Only the app's owner or a moderator can make its source private.";
export const SOURCE_PUBLISH_EMPTY_MESSAGE =
  "This app's source repository has no commits on its main branch yet.";
export const SOURCE_TAKEN_DOWN_MESSAGE =
  "A moderator took this app's source down, so it cannot be made public again until a moderator lifts that.";
export const SOURCE_LIFT_FORBIDDEN_MESSAGE = 'Only a moderator can lift a source takedown.';
export const SOURCE_PUBLISH_CHANGED_MESSAGE =
  "This app's published source changed while it was being checked. Try again.";
export const SOURCE_PUBLISH_BUSY_MESSAGE =
  "The app's source repository is being written right now. Try again in a moment.";
export const sourcePublishOtherLinkMessage = (url: string) =>
  `This app's listing already links its source at ${url}. Remove "repository" from block.manifest.json and resubmit first.`;
export const sourceScanUnreadableMessage = (path: string) =>
  `The source could not be checked for secrets (${path} could not be read in full), so it was not made public. Try again later.`;
export const sourceScanTooLargeMessage = (what: string) =>
  `The source is too large to check for secrets automatically (${what}), so it was not made public.`;

const log = (type: 'info' | 'warning' | 'error', message: string, data: Record<string, unknown>) =>
  logToAxiom({ name: 'app-source-publish', type, message, ...data }, 'webhooks');

type Forgejo = typeof ForgejoService;
const forgejo = (): Promise<Forgejo> => import('~/server/services/blocks/forgejo.service');

// ── The publication record ────────────────────────────────────────────────────────────────────

const publicationKey = (listingId: string) => `app-source-publish:${listingId}`;

/** The listing's publication, or `null` when its source is not published. */
export async function readSourcePublication(
  listingId: string,
  db: Pick<typeof dbRead, 'keyValue'> = dbRead
): Promise<SourcePublication | null> {
  const row = await db.keyValue.findUnique({ where: { key: publicationKey(listingId) } });
  const value = row?.value as Partial<SourcePublication> | null | undefined;
  if (!value || typeof value.slug !== 'string' || typeof value.sha !== 'string') return null;
  return value as SourcePublication;
}

async function writeSourcePublication(listingId: string, value: SourcePublication) {
  await dbWrite.keyValue.upsert({
    where: { key: publicationKey(listingId) },
    create: { key: publicationKey(listingId), value },
    update: { value },
  });
}

async function deleteSourcePublication(listingId: string) {
  await dbWrite.keyValue.deleteMany({ where: { key: publicationKey(listingId) } });
}

/** A moderator's unpublish: while it stands, the owner cannot publish the source again. */
export type SourceTakedown = { byUserId: number; at: string; reason: string | null };

const takedownKey = (listingId: string) => `app-source-takedown:${listingId}`;

/** The takedown standing on the listing's source, or `null`. */
export async function readSourceTakedown(
  listingId: string,
  db: Pick<typeof dbRead, 'keyValue'> = dbRead
): Promise<SourceTakedown | null> {
  const row = await db.keyValue.findUnique({ where: { key: takedownKey(listingId) } });
  const value = row?.value as Partial<SourceTakedown> | null | undefined;
  return value && typeof value.byUserId === 'number' ? (value as SourceTakedown) : null;
}

// ── The scan ──────────────────────────────────────────────────────────────────────────────────

function tooLarge(what: string): TRPCError {
  return new TRPCError({ code: 'PRECONDITION_FAILED', message: sourceScanTooLargeMessage(what) });
}

/**
 * Scan every file of `civitai-apps-src/<slug>` at `sha` (`scanFiles`): the raw bytes, the same
 * bytes the source view serves. The sizes the tree reports are checked against
 * {@link SOURCE_SCAN_LIMITS} BEFORE any blob is read, so an oversized source (a tiny push of a
 * huge zero-filled file included) is refused without being loaded; each blob is scanned as it
 * arrives and dropped. Throws PRECONDITION_FAILED past the limits.
 */
export async function scanSourceAt(
  slug: string,
  sha: string
): Promise<{ findings: SecretFinding[]; files: number }> {
  const fj = await forgejo();
  const tree = [...(await fj.listRepoTreeEntriesAtRef(slug, sha, FORGEJO_SOURCE_ORG))];
  let total = 0;
  for (const [, entry] of tree) {
    // A size the host did not report cannot be bounded, so it is refused like an oversized one.
    total += entry.size ?? Number.POSITIVE_INFINITY;
    if (total > SOURCE_SCAN_LIMITS.maxBytes)
      throw tooLarge(`more than ${SOURCE_SCAN_LIMITS.maxBytes} bytes`);
  }
  const perFile: SecretFinding[][] = [];
  let next = 0;
  const worker = async () => {
    while (next < tree.length) {
      const index = next++;
      const [path, entry] = tree[index];
      // The raw endpoint, not the blob API: the latter leaves out the content of a large blob.
      const content = await fj.getSourceRepoRawFile(slug, sha, path);
      if (content.byteLength !== entry.size)
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: sourceScanUnreadableMessage(path),
        });
      perFile[index] = await scanFiles(sha, [{ path, content }]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(SOURCE_SCAN_LIMITS.concurrency, tree.length) }, worker)
  );
  return { findings: perFile.flat(), files: tree.length };
}

// ── Who may act, on which app ─────────────────────────────────────────────────────────────────

type Target = {
  listingId: string;
  slug: string;
  status: string;
  role: 'owner' | 'moderator';
  url: string;
};

/**
 * The listing's app and its source repo, when `actor` may act on it: the app block's owner (not
 * banned), or a moderator when `allowModerator`. The repo must be the one governing the listing's
 * own app block (a source repo whose slug was taken by someone else's app never matches).
 */
async function resolveTarget(
  appListingId: string,
  actor: SourcePublishActor,
  allowModerator: boolean
): Promise<Target> {
  // primary: the listing's status and owner guard the write that follows.
  const listing = await dbWrite.appListing.findUnique({
    where: { id: appListingId },
    select: {
      id: true,
      slug: true,
      kind: true,
      status: true,
      appBlockId: true,
      revisionOfId: true,
    },
  });
  if (!listing || listing.kind !== 'onsite' || listing.revisionOfId || !listing.appBlockId)
    throw new TRPCError({ code: 'NOT_FOUND', message: NO_SOURCE_REPO_MESSAGE });
  const block = await dbRead.appBlock.findUnique({
    where: { id: listing.appBlockId },
    select: { app: { select: { userId: true } } },
  });
  const isOwner = block?.app?.userId === actor.id && !actor.bannedAt;
  if (!isOwner && !(allowModerator && actor.isModerator))
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: allowModerator
        ? SOURCE_UNPUBLISH_FORBIDDEN_MESSAGE
        : SOURCE_PUBLISH_FORBIDDEN_MESSAGE,
    });

  const read = await readSourceRepo(listing.slug);
  if (!read.row || (await sourceRepoGoverningBlockId(read.row)) !== listing.appBlockId)
    throw new TRPCError({ code: 'NOT_FOUND', message: NO_SOURCE_REPO_MESSAGE });

  const view = platformSourceRepoFor(listing.slug);
  const url = platformSourceRepoUrl(view);
  // The link must be one the store's own rule accepts for this app, or it is never written.
  if (!url || !validateRepositoryUrl(url, view).ok)
    throw new Error(`source link for ${listing.slug} does not validate`);
  return {
    listingId: listing.id,
    slug: listing.slug,
    status: listing.status,
    role: isOwner ? 'owner' : 'moderator',
    url,
  };
}

/**
 * Whether `appListingId` is `actor`'s own on-site listing that was never approved (no app block yet).
 * Its source cannot be published until a moderator approves it, which a publish says in those words
 * rather than as a missing repo. Read only after {@link resolveTarget} refused, and only the owner
 * (by the canonical resolver, `resolveListingAccess`) learns this; anyone else still gets the
 * not-found answer.
 */
async function isOwnNeverApprovedListing(
  appListingId: string,
  actor: SourcePublishActor
): Promise<boolean> {
  if (actor.bannedAt) return false;
  const access = await resolveListingAccess(appListingId, actor.id);
  return (
    !!access &&
    access.role === 'owner' &&
    access.kind === 'onsite' &&
    access.appBlockId === null &&
    // Not a revision: a publish names the listing itself.
    access.seatListingId === access.appListingId
  );
}

/** Set (or, with `null`, clear where it is `url`) the link on the listing and its open revision. */
async function writeListingLink(listingId: string, url: string, value: string | null) {
  await dbWrite.appListing.updateMany({
    where: {
      OR: [{ id: listingId }, { revisionOfId: listingId }],
      ...(value === null ? { sourceRepoUrl: url } : {}),
    },
    data: { sourceRepoUrl: value },
  });
  try {
    const { bustAppListingCatalogCache } = await import(
      '~/server/services/blocks/app-listing.service'
    );
    await bustAppListingCatalogCache();
  } catch {
    // The store catalog cache expires on its own; the link is written either way.
  }
}

// ── The operations ────────────────────────────────────────────────────────────────────────────

export type SourcePublishResult = {
  public: boolean;
  /** The listing's Source link (the source view), or `null` once unpublished. */
  url: string | null;
  /** The commit the source view serves, or `null` once unpublished. */
  sha: string | null;
  /** Whether this call changed what is published (`false`: it already was exactly this). */
  changed: boolean;
};

/**
 * Publish the app's source at the current head of `main`, and link its source view as the
 * listing's Source. Owner only. Idempotent: the head already published is linked again and nothing
 * else happens; a newer head is scanned and re-pinned. Refused for a listing that is not live, one
 * that links another source, an empty repo, and files the secret scan flags.
 */
async function publishAppSourceUnlogged(args: {
  appListingId: string;
  actor: SourcePublishActor;
}): Promise<SourcePublishResult> {
  let t: Target;
  try {
    t = await resolveTarget(args.appListingId, args.actor, false);
  } catch (err) {
    if (
      err instanceof TRPCError &&
      err.code === 'NOT_FOUND' &&
      (await isOwnNeverApprovedListing(args.appListingId, args.actor))
    )
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: SOURCE_PUBLISH_NOT_LIVE_MESSAGE,
      });
    throw err;
  }
  if (t.status !== 'approved')
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: SOURCE_PUBLISH_NOT_LIVE_MESSAGE });
  // primary: a takedown a moderator just wrote must hold.
  if (await readSourceTakedown(t.listingId, dbWrite))
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: SOURCE_TAKEN_DOWN_MESSAGE });
  const column = await readListingSourceRepoUrl(t.listingId, dbWrite);
  assertSourceRepoWritable(column.available);
  if (column.value && column.value !== t.url)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: sourcePublishOtherLinkMessage(column.value),
    });

  const audit = { slug: t.slug, appListingId: t.listingId, actorUserId: args.actor.id };
  const fj = await forgejo();
  const head = await fj.getBranchHead(FORGEJO_SOURCE_ORG, t.slug, SOURCE_MAIN_BRANCH);
  if (!head)
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: SOURCE_PUBLISH_EMPTY_MESSAGE });
  const current = await readSourcePublication(t.listingId, dbWrite);
  const alreadyPinned = current?.sha === head && current.slug === t.slug;

  // The scan reads one immutable commit, so it runs OUTSIDE the lock: the lock is held only for
  // the checks and the write below, never for as long as a scan may take.
  const scan = alreadyPinned ? null : await scanSourceAt(t.slug, head);
  if (scan?.findings.length) {
    log('warning', 'refused: secret scan', {
      ...audit,
      sha: head,
      files: scan.files,
      findings: scan.findings.length,
    });
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: secretScanRefusalMessage(scan.findings),
    });
  }

  const result = await withSourceRepoLock(t.slug, async (): Promise<SourcePublishResult> => {
    // Under the lock, right before the write: a moderator's takedown or a ban of the owner that
    // landed while the scan ran (a ban's cleanup takes this lock too) must hold.
    const refused = await takedownOrBanRefusal(t.listingId, args.actor.id);
    if (refused) throw refused;
    // What was published is what this call read before it scanned, or another call changed it
    // meanwhile (an unpublish, or a publish of another commit): never write over that.
    const now = await readSourcePublication(t.listingId, dbWrite);
    if ((now?.sha ?? null) !== (current?.sha ?? null))
      throw new TRPCError({ code: 'CONFLICT', message: SOURCE_PUBLISH_CHANGED_MESSAGE });
    if (alreadyPinned) {
      await writeListingLink(t.listingId, t.url, t.url);
      log('info', 'already published; linked', { ...audit, sha: head });
      return { public: true, url: t.url, sha: head, changed: false };
    }
    // The commit pinned is the one scanned, whatever `main` points at by now.
    await writeSourcePublication(t.listingId, {
      slug: t.slug,
      sha: head,
      publishedAt: new Date().toISOString(),
      publishedByUserId: args.actor.id,
    });
    await writeListingLink(t.listingId, t.url, t.url);
    // After the write: a ban whose cleanup could not get this lock cleared nothing (there was
    // nothing yet), so a ban or takedown that landed since the reads above takes the pin back.
    const after = await takedownOrBanRefusal(t.listingId, args.actor.id);
    if (after) {
      await deleteSourcePublication(t.listingId);
      await writeListingLink(t.listingId, t.url, null);
      log('warning', 'pin taken back: banned or taken down meanwhile', { ...audit, sha: head });
      throw after;
    }
    log('info', current ? 'republished' : 'published', {
      ...audit,
      sha: head,
      previousSha: current?.sha ?? null,
      files: scan?.files ?? 0,
    });
    return { public: true, url: t.url, sha: head, changed: true };
  });
  if (!result) throw new TRPCError({ code: 'CONFLICT', message: SOURCE_PUBLISH_BUSY_MESSAGE });
  return result;
}

/**
 * Stop publishing the app's source and clear its Source link. Owner or moderator. Idempotent. A
 * moderator's unpublish (of an app that is not theirs) also records a takedown with `reason`, which
 * keeps the owner from publishing again until a moderator lifts it ({@link liftSourceTakedown}).
 */
async function unpublishAppSourceUnlogged(args: {
  appListingId: string;
  actor: SourcePublishActor;
  reason?: string | null;
}): Promise<SourcePublishResult> {
  const t = await resolveTarget(args.appListingId, args.actor, true);
  const result = await withSourceRepoLock(t.slug, async (): Promise<SourcePublishResult> => {
    const before = await readSourcePublication(t.listingId, dbWrite);
    if (t.role === 'moderator') {
      const takedown: SourceTakedown = {
        byUserId: args.actor.id,
        at: new Date().toISOString(),
        reason: args.reason?.trim() || null,
      };
      await dbWrite.keyValue.upsert({
        where: { key: takedownKey(t.listingId) },
        create: { key: takedownKey(t.listingId), value: takedown },
        update: { value: takedown },
      });
    }
    await deleteSourcePublication(t.listingId);
    if ((await readListingSourceRepoUrl(t.listingId, dbWrite)).available)
      await writeListingLink(t.listingId, t.url, null);
    log('info', 'unpublished', {
      slug: t.slug,
      appListingId: t.listingId,
      actorUserId: args.actor.id,
      role: t.role,
      sha: before?.sha ?? null,
      takedown: t.role === 'moderator',
    });
    return { public: false, url: null, sha: null, changed: !!before };
  });
  if (!result) throw new TRPCError({ code: 'CONFLICT', message: SOURCE_PUBLISH_BUSY_MESSAGE });
  return result;
}

/** The refusal a takedown or the owner's ban now calls for, read on the primary; else `null`. */
async function takedownOrBanRefusal(listingId: string, ownerId: number): Promise<TRPCError | null> {
  if (await readSourceTakedown(listingId, dbWrite))
    return new TRPCError({ code: 'PRECONDITION_FAILED', message: SOURCE_TAKEN_DOWN_MESSAGE });
  // primary: a ban written moments ago must stop the pin.
  const owner = await dbWrite.user.findUnique({
    where: { id: ownerId },
    select: { bannedAt: true },
  });
  return !owner || owner.bannedAt
    ? new TRPCError({ code: 'FORBIDDEN', message: SOURCE_PUBLISH_FORBIDDEN_MESSAGE })
    : null;
}

/** A moderator lifts a takedown; the owner may then publish again. Idempotent. */
async function liftSourceTakedownUnlogged(args: {
  appListingId: string;
  actor: SourcePublishActor;
}): Promise<{ lifted: boolean }> {
  if (!args.actor.isModerator)
    throw new TRPCError({ code: 'FORBIDDEN', message: SOURCE_LIFT_FORBIDDEN_MESSAGE });
  const { count } = await dbWrite.keyValue.deleteMany({
    where: { key: takedownKey(args.appListingId) },
  });
  log('info', 'takedown lifted', {
    appListingId: args.appListingId,
    actorUserId: args.actor.id,
    lifted: count > 0,
  });
  return { lifted: count > 0 };
}

export type SourcePublishState = {
  /** The app has a source repo on Civitai that this listing's app governs. */
  hasSourceRepo: boolean;
  /** The commit the source view serves, or `null` when unpublished. */
  publishedSha: string | null;
  /** The head of `main` now, or `null` when it could not be read. */
  headSha: string | null;
  /** The listing's Source link is the source view. */
  linked: boolean;
  url: string | null;
  /** The caller may publish (the owner, the listing live, no takedown standing). */
  canPublish: boolean;
  /** A moderator's takedown standing on the source, or `null`. */
  takedown: { at: string; reason: string | null } | null;
  /** The caller is a moderator who may lift that takedown. */
  canLift: boolean;
};

/** What the listing editor's Source panel shows. Owner or moderator. */
export async function getAppSourcePublishState(args: {
  appListingId: string;
  actor: SourcePublishActor;
}): Promise<SourcePublishState> {
  let t: Target;
  try {
    t = await resolveTarget(args.appListingId, args.actor, true);
  } catch (err) {
    if (err instanceof TRPCError && err.code === 'NOT_FOUND')
      return {
        hasSourceRepo: false,
        publishedSha: null,
        headSha: null,
        linked: false,
        url: null,
        canPublish: false,
        takedown: null,
        canLift: false,
      };
    throw err;
  }
  const [publication, column, headSha, takedown] = await Promise.all([
    readSourcePublication(t.listingId),
    readListingSourceRepoUrl(t.listingId, dbRead),
    forgejo()
      .then((fj) => fj.getBranchHead(FORGEJO_SOURCE_ORG, t.slug, SOURCE_MAIN_BRANCH))
      .catch(() => null),
    readSourceTakedown(t.listingId),
  ]);
  return {
    hasSourceRepo: true,
    publishedSha: publication?.sha ?? null,
    headSha,
    linked: column.value === t.url,
    url: t.url,
    canPublish: t.role === 'owner' && t.status === 'approved' && !takedown,
    takedown: takedown ? { at: takedown.at, reason: takedown.reason } : null,
    canLift: !!takedown && args.actor.isModerator,
  };
}

/**
 * A ban: every published source of an app the user owns is unpublished and its listing's Source
 * link cleared. Best-effort per listing; returns how many it unpublished.
 */
export async function unpublishSourcesForUser(userId: number): Promise<number> {
  let rows: Array<{ slug: string; listingId: string }>;
  try {
    rows = (await dbWrite.$queryRaw`SELECT al."slug", al."id" AS "listingId"
        FROM "app_listings" al
        JOIN "app_blocks" ab ON ab."id" = al."app_block_id"
        JOIN "OauthClient" oc ON oc."id" = ab."app_id"
      WHERE oc."userId" = ${userId} AND al."kind" = 'onsite'
        AND al."revision_of_id" IS NULL`) as Array<{ slug: string; listingId: string }>;
  } catch (err) {
    if (isMissingTableError(err)) return 0;
    throw err;
  }
  let changed = 0;
  for (const { slug, listingId } of rows) {
    try {
      const clear = async () => {
        if (!(await readSourcePublication(listingId, dbWrite))) return false;
        await deleteSourcePublication(listingId);
        const url = platformSourceRepoUrl(platformSourceRepoFor(slug));
        if (url && (await readListingSourceRepoUrl(listingId, dbWrite)).available)
          await writeListingLink(listingId, url, null);
        return true;
      };
      // Under the slug's lock, as a publish writes: one already past its checks finishes first.
      // When the lock stays held (an App Assistant save, or that publish), clear without it. The
      // ban is written before this cleanup runs, and a publish reads it again AFTER writing its
      // pin, still under the lock, and takes the pin back: so either this clear removes the pin,
      // or the publish does.
      if ((await withSourceRepoLock(slug, clear)) ?? (await clear())) changed += 1;
    } catch (err) {
      log('error', 'ban: unpublishing a source failed', {
        slug,
        userId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  log('info', 'ban: sources unpublished', { userId, listings: rows.length, changed });
  return changed;
}

/** Log a refusal (a TRPCError) of `action` with its listing and actor, and rethrow it. */
function logRefusal(
  action: string,
  args: { appListingId: string; actor: SourcePublishActor }
): (err: unknown) => never {
  return (err) => {
    if (err instanceof TRPCError)
      log('info', 'refused', {
        action,
        appListingId: args.appListingId,
        actorUserId: args.actor.id,
        code: err.code,
        reason: err.message.slice(0, 300),
      });
    throw err;
  };
}

/**
 * Publish the app's source at the current head of `main` ({@link publishAppSourceUnlogged}),
 * logging a refusal.
 */
export function publishAppSource(
  args: Parameters<typeof publishAppSourceUnlogged>[0]
): Promise<SourcePublishResult> {
  return publishAppSourceUnlogged(args).catch(logRefusal('publish', args));
}

/** Unpublish the app's source ({@link unpublishAppSourceUnlogged}), logging a refusal. */
export function unpublishAppSource(
  args: Parameters<typeof unpublishAppSourceUnlogged>[0]
): Promise<SourcePublishResult> {
  return unpublishAppSourceUnlogged(args).catch(logRefusal('unpublish', args));
}

/** Lift a source takedown ({@link liftSourceTakedownUnlogged}), logging a refusal. */
export function liftSourceTakedown(
  args: Parameters<typeof liftSourceTakedownUnlogged>[0]
): Promise<{ lifted: boolean }> {
  return liftSourceTakedownUnlogged(args).catch(logRefusal('lift', args));
}
