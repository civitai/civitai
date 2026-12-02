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
 * commit reachable from that head and refuses on a finding.
 *
 * The record lives in `KeyValue` (`app-source-publish:<listingId>`), so the feature needs no
 * migration. Each outcome is logged (`app-source-publish`), with the actor and their role.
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
import { isMissingTableError } from '~/server/services/blocks/app-access.service';
import { SOURCE_MAIN_BRANCH } from '~/server/services/blocks/app-source-repo.plan';
import {
  readSourceRepo,
  sourceRepoGoverningBlockId,
  withSourceRepoLock,
} from '~/server/services/blocks/app-source-repo.service';
import { FORGEJO_SOURCE_ORG } from '~/server/services/blocks/forgejo-orgs';
import { platformSourceRepoFor } from '~/server/services/blocks/platform-source-link';
import {
  scanCommitDiff,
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

/** Bounds on one history scan. Past any of them the publish is refused, never partly scanned. */
export const SOURCE_SCAN_LIMITS = {
  /** Distinct commits diffed. */
  maxCommits: 1000,
  /** Total diff text read, in characters. */
  maxDiffChars: 64 * 1024 * 1024,
  /** Commit list pages read. */
  maxListPages: 100,
  pageSize: 50,
  /** Diffs read at once. */
  concurrency: 6,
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
export const SOURCE_PUBLISH_BUSY_MESSAGE =
  "The app's source repository is being written right now. Try again in a moment.";
export const sourcePublishOtherLinkMessage = (url: string) =>
  `This app's listing already links its source at ${url}. Remove "repository" from block.manifest.json and resubmit first.`;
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

// ── The history scan ──────────────────────────────────────────────────────────────────────────

function tooLarge(what: string): TRPCError {
  return new TRPCError({ code: 'PRECONDITION_FAILED', message: sourceScanTooLargeMessage(what) });
}

/**
 * Every commit reachable from `head`, newest first. Paged until a page comes back empty, so a host
 * page size below the one asked for cannot end the walk early.
 */
async function commitsReachableFrom(slug: string, head: string): Promise<string[]> {
  const fj = await forgejo();
  const { pageSize, maxListPages, maxCommits } = SOURCE_SCAN_LIMITS;
  const seen = new Set<string>();
  for (let page = 1; ; page++) {
    if (page > maxListPages) throw tooLarge(`more than ${maxListPages} pages of commits`);
    const rows = await fj.listSourceRepoCommitPage(slug, head, page, pageSize);
    if (rows.length === 0) return [...seen];
    for (const sha of rows) seen.add(sha);
    if (seen.size > maxCommits) throw tooLarge(`more than ${maxCommits} commits`);
  }
}

/** The findings in `commits`' diffs, read a few at a time, in history order. */
async function scanCommits(slug: string, commits: readonly string[]): Promise<SecretFinding[]> {
  const fj = await forgejo();
  const perCommit: SecretFinding[][] = [];
  let diffChars = 0;
  let next = 0;
  const worker = async () => {
    while (next < commits.length) {
      const index = next++;
      const diff = await fj.getSourceRepoCommitDiff(slug, commits[index]);
      diffChars += diff.length;
      if (diffChars > SOURCE_SCAN_LIMITS.maxDiffChars)
        throw tooLarge(`more than ${SOURCE_SCAN_LIMITS.maxDiffChars} characters of changes`);
      perCommit[index] = scanCommitDiff(commits[index], diff);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(SOURCE_SCAN_LIMITS.concurrency, commits.length) }, worker)
  );
  return perCommit.flat();
}

/**
 * Scan the history of `civitai-apps-src/<slug>` up to `head`: every commit `head` reaches. Throws
 * PRECONDITION_FAILED past {@link SOURCE_SCAN_LIMITS}.
 */
export async function scanSourceHistory(
  slug: string,
  head: string
): Promise<{ findings: SecretFinding[]; commits: number }> {
  const commits = await commitsReachableFrom(slug, head);
  return { findings: await scanCommits(slug, commits), commits: commits.length };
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
 * that links another source, an empty repo, and a history the secret scan flags.
 */
export async function publishAppSource(args: {
  appListingId: string;
  actor: SourcePublishActor;
}): Promise<SourcePublishResult> {
  const t = await resolveTarget(args.appListingId, args.actor, false);
  if (t.status !== 'approved')
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: SOURCE_PUBLISH_NOT_LIVE_MESSAGE });
  const column = await readListingSourceRepoUrl(t.listingId, dbWrite);
  assertSourceRepoWritable(column.available);
  if (column.value && column.value !== t.url)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: sourcePublishOtherLinkMessage(column.value),
    });

  const audit = { slug: t.slug, appListingId: t.listingId, actorUserId: args.actor.id };
  const result = await withSourceRepoLock(t.slug, async (): Promise<SourcePublishResult> => {
    const fj = await forgejo();
    const head = await fj.getBranchHead(FORGEJO_SOURCE_ORG, t.slug, SOURCE_MAIN_BRANCH);
    if (!head)
      throw new TRPCError({ code: 'PRECONDITION_FAILED', message: SOURCE_PUBLISH_EMPTY_MESSAGE });
    const current = await readSourcePublication(t.listingId, dbWrite);
    if (current?.sha === head && current.slug === t.slug) {
      await writeListingLink(t.listingId, t.url, t.url);
      log('info', 'already published; linked', { ...audit, sha: head });
      return { public: true, url: t.url, sha: head, changed: false };
    }

    const scan = await scanSourceHistory(t.slug, head);
    if (scan.findings.length) {
      log('warning', 'refused: secret scan', {
        ...audit,
        sha: head,
        commits: scan.commits,
        findings: scan.findings.length,
      });
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: secretScanRefusalMessage(scan.findings),
      });
    }
    await writeSourcePublication(t.listingId, {
      slug: t.slug,
      sha: head,
      publishedAt: new Date().toISOString(),
      publishedByUserId: args.actor.id,
    });
    await writeListingLink(t.listingId, t.url, t.url);
    log('info', current ? 'republished' : 'published', {
      ...audit,
      sha: head,
      previousSha: current?.sha ?? null,
      commits: scan.commits,
    });
    return { public: true, url: t.url, sha: head, changed: true };
  });
  if (!result) throw new TRPCError({ code: 'CONFLICT', message: SOURCE_PUBLISH_BUSY_MESSAGE });
  return result;
}

/** Stop publishing the app's source and clear its Source link. Owner or moderator. Idempotent. */
export async function unpublishAppSource(args: {
  appListingId: string;
  actor: SourcePublishActor;
}): Promise<SourcePublishResult> {
  const t = await resolveTarget(args.appListingId, args.actor, true);
  const result = await withSourceRepoLock(t.slug, async (): Promise<SourcePublishResult> => {
    const before = await readSourcePublication(t.listingId, dbWrite);
    await deleteSourcePublication(t.listingId);
    if ((await readListingSourceRepoUrl(t.listingId, dbWrite)).available)
      await writeListingLink(t.listingId, t.url, null);
    log('info', 'unpublished', {
      slug: t.slug,
      appListingId: t.listingId,
      actorUserId: args.actor.id,
      role: t.role,
      sha: before?.sha ?? null,
    });
    return { public: false, url: null, sha: null, changed: !!before };
  });
  if (!result) throw new TRPCError({ code: 'CONFLICT', message: SOURCE_PUBLISH_BUSY_MESSAGE });
  return result;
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
  /** The caller may publish (the owner, the listing live). */
  canPublish: boolean;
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
      };
    throw err;
  }
  const [publication, column, headSha] = await Promise.all([
    readSourcePublication(t.listingId),
    readListingSourceRepoUrl(t.listingId, dbRead),
    forgejo()
      .then((fj) => fj.getBranchHead(FORGEJO_SOURCE_ORG, t.slug, SOURCE_MAIN_BRANCH))
      .catch(() => null),
  ]);
  return {
    hasSourceRepo: true,
    publishedSha: publication?.sha ?? null,
    headSha,
    linked: column.value === t.url,
    url: t.url,
    canPublish: t.role === 'owner' && t.status === 'approved',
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
      if (!(await readSourcePublication(listingId, dbWrite))) continue;
      await deleteSourcePublication(listingId);
      const url = platformSourceRepoUrl(platformSourceRepoFor(slug));
      if (url && (await readListingSourceRepoUrl(listingId, dbWrite)).available)
        await writeListingLink(listingId, url, null);
      changed += 1;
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
