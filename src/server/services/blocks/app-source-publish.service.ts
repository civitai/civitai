/**
 * Make an app's SOURCE repo (`civitai-apps-src/<slug>`, `app-source-repo.service`) public, linked as
 * its store listing's Source, or private again. Opt-in per app, by its owner or a moderator.
 *
 * Only the source repo: every git-host call here goes through the `*SourceRepo*` helpers of
 * `forgejo.service`, which name the source org themselves, so the build and review repos are out
 * of reach. Collaborator rows are not touched: public adds anonymous read, write stays with the
 * seats it was granted to.
 *
 * Publishing refuses when the secret scan (`source-repo-secret-scan.ts`) flags anything in the
 * repo's history, and scans again after the flip for commits pushed meanwhile; a finding then flips
 * it back. Each outcome is logged (`app-source-publish`), with the actor and their role.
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
import {
  readSourceRepo,
  sourceRepoGoverningBlockId,
  withSourceRepoLock,
} from '~/server/services/blocks/app-source-repo.service';
import { platformSourceRepoFor } from '~/server/services/blocks/platform-source-link';
import {
  scanCommitDiff,
  secretScanRefusalMessage,
  type SecretFinding,
} from '~/server/services/blocks/source-repo-secret-scan';

export type SourcePublishActor = { id: number; isModerator: boolean; bannedAt?: Date | null };

/** Bounds on one history scan. Past any of them the publish is refused, never partly scanned. */
export const SOURCE_SCAN_LIMITS = {
  /** Distinct commits diffed. */
  maxCommits: 1000,
  /** Total diff text read, in characters. */
  maxDiffChars: 64 * 1024 * 1024,
  /** Branch, tag, pull request and commit list pages read. */
  maxListPages: 400,
  pageSize: 50,
  /** Diffs read at once. */
  concurrency: 6,
} as const;

export const NO_SOURCE_REPO_MESSAGE =
  'This app has no source repository on Civitai to publish. One is made when App Assistant saves the app or when it is forked.';
export const SOURCE_PUBLISH_NOT_LIVE_MESSAGE =
  'The source can be made public once the app is approved and live in the App Store.';
export const SOURCE_PUBLISH_FORBIDDEN_MESSAGE =
  "Only the app's owner can change whether its source is public.";
export const SOURCE_PUBLISH_FORK_MESSAGE =
  "This app's source repository shares its history with the app's private build repository, so it cannot be made public.";
export const SOURCE_PUBLISH_BUSY_MESSAGE =
  "The app's source repository is being written right now. Try again in a moment.";
export const sourcePublishOtherLinkMessage = (url: string) =>
  `This app's listing already links its source at ${url}. Remove "repository" from block.manifest.json and resubmit first.`;
export const sourceScanTooLargeMessage = (what: string) =>
  `The source repository is too large to check for secrets automatically (${what}), so it was not made public.`;

const log = (type: 'info' | 'warning' | 'error', message: string, data: Record<string, unknown>) =>
  logToAxiom({ name: 'app-source-publish', type, message, ...data }, 'webhooks');

type Forgejo = typeof ForgejoService;
const forgejo = (): Promise<Forgejo> => import('~/server/services/blocks/forgejo.service');

// ── The history scan ──────────────────────────────────────────────────────────────────────────

function tooLarge(what: string): TRPCError {
  return new TRPCError({ code: 'PRECONDITION_FAILED', message: sourceScanTooLargeMessage(what) });
}

/**
 * Every commit reachable from the repo's branches, tags and pull request heads that `seen` does not
 * hold yet (added to it). Each list is paged until a page comes back empty, so a host page size
 * below the one asked for cannot end a walk early.
 */
async function newReachableCommits(
  slug: string,
  seen: Set<string>,
  budget: { listPages: number }
): Promise<string[]> {
  const fj = await forgejo();
  const { pageSize, maxListPages, maxCommits } = SOURCE_SCAN_LIMITS;
  const page = async <T>(read: (page: number) => Promise<T[]>): Promise<T[]> => {
    const out: T[] = [];
    for (let n = 1; ; n++) {
      if (++budget.listPages > maxListPages) throw tooLarge(`more than ${maxListPages} list pages`);
      const rows = await read(n);
      if (rows.length === 0) return out;
      out.push(...rows);
    }
  };
  const heads = new Set<string>();
  for (const kind of ['branches', 'tags', 'pulls'] as const)
    for (const sha of await page((n) => fj.listSourceRepoRefPage(slug, kind, n, pageSize)))
      heads.add(sha);

  const found: string[] = [];
  for (const head of heads) {
    if (seen.has(head)) continue;
    for (const sha of await page((n) => fj.listSourceRepoCommitPage(slug, head, n, pageSize))) {
      if (seen.has(sha)) continue;
      seen.add(sha);
      found.push(sha);
      if (seen.size > maxCommits) throw tooLarge(`more than ${maxCommits} commits`);
    }
  }
  return found;
}

/** The findings in `commits`' diffs, read a few at a time. */
async function scanCommits(
  slug: string,
  commits: readonly string[],
  budget: { diffChars: number }
): Promise<SecretFinding[]> {
  const fj = await forgejo();
  // Per commit, so the findings come out in history order whichever diff answered first.
  const perCommit: SecretFinding[][] = [];
  let next = 0;
  const worker = async () => {
    while (next < commits.length) {
      const index = next++;
      const diff = await fj.getSourceRepoCommitDiff(slug, commits[index]);
      budget.diffChars += diff.length;
      if (budget.diffChars > SOURCE_SCAN_LIMITS.maxDiffChars)
        throw tooLarge(`more than ${SOURCE_SCAN_LIMITS.maxDiffChars} characters of changes`);
      perCommit[index] = scanCommitDiff(commits[index], diff);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(SOURCE_SCAN_LIMITS.concurrency, commits.length) }, worker)
  );
  return perCommit.flat();
}

export type SourceHistoryScan = { findings: SecretFinding[]; commits: Set<string> };

/**
 * Scan the history of `civitai-apps-src/<slug>`: every commit not in `already` that a branch, a tag
 * or a pull request head reaches. Throws PRECONDITION_FAILED past {@link SOURCE_SCAN_LIMITS}.
 */
export async function scanSourceRepoHistory(
  slug: string,
  already: ReadonlySet<string> = new Set()
): Promise<SourceHistoryScan> {
  const commits = new Set(already);
  const fresh = await newReachableCommits(slug, commits, { listPages: 0 });
  const findings = await scanCommits(slug, fresh, { diffChars: 0 });
  return { findings, commits };
}

// ── Who may act, on which repo ────────────────────────────────────────────────────────────────

type Target = {
  listingId: string;
  slug: string;
  status: string;
  role: 'owner' | 'moderator';
  url: string;
};

/**
 * The listing's app and its source repo, when `actor` may change it: the app block's owner, or a
 * moderator. The repo must be the one governing the listing's own app block (a source repo whose
 * slug was taken by someone else's app never matches).
 */
async function resolveTarget(appListingId: string, actor: SourcePublishActor): Promise<Target> {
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
  const isOwner = block?.app?.userId === actor.id;
  if (!actor.isModerator && (!isOwner || actor.bannedAt))
    throw new TRPCError({ code: 'FORBIDDEN', message: SOURCE_PUBLISH_FORBIDDEN_MESSAGE });

  const read = await readSourceRepo(listing.slug);
  if (!read.row || (await sourceRepoGoverningBlockId(read.row)) !== listing.appBlockId)
    throw new TRPCError({ code: 'NOT_FOUND', message: NO_SOURCE_REPO_MESSAGE });

  const repo = platformSourceRepoFor(listing.slug);
  const url = platformSourceRepoUrl(repo);
  // The link must be one the store's own rule accepts for this app, or it is never written.
  if (!url || !validateRepositoryUrl(url, repo).ok)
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
  /** The listing's Source link to the repo, or `null` once unpublished. */
  url: string | null;
  /** Whether this call changed the repo's visibility (`false`: it already was). */
  changed: boolean;
};

/**
 * Make the app's source repo public and link it as its listing's Source. Idempotent: an already
 * public repo is linked again and nothing else happens. Refused for a listing that is not live, one
 * that links another source, a repo the host keeps private (a fork of a private repo), and a history
 * the secret scan flags.
 */
export async function publishAppSource(args: {
  appListingId: string;
  actor: SourcePublishActor;
}): Promise<SourcePublishResult> {
  const t = await resolveTarget(args.appListingId, args.actor);
  if (t.status !== 'approved')
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: SOURCE_PUBLISH_NOT_LIVE_MESSAGE });
  const column = await readListingSourceRepoUrl(t.listingId, dbWrite);
  assertSourceRepoWritable(column.available);
  if (column.value && column.value !== t.url)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: sourcePublishOtherLinkMessage(column.value),
    });

  const audit = {
    slug: t.slug,
    appListingId: t.listingId,
    actorUserId: args.actor.id,
    role: t.role,
  };
  const result = await withSourceRepoLock(t.slug, async (): Promise<SourcePublishResult> => {
    const fj = await forgejo();
    const visibility = await fj.getSourceRepoVisibility(t.slug);
    if (!visibility) throw new TRPCError({ code: 'NOT_FOUND', message: NO_SOURCE_REPO_MESSAGE });
    if (!visibility.private) {
      await writeListingLink(t.listingId, t.url, t.url);
      log('info', 'already public; linked', audit);
      return { public: true, url: t.url, changed: false };
    }
    if (visibility.forkOfPrivate)
      throw new TRPCError({ code: 'PRECONDITION_FAILED', message: SOURCE_PUBLISH_FORK_MESSAGE });

    const scan = await scanSourceRepoHistory(t.slug);
    if (scan.findings.length) {
      log('warning', 'refused: secret scan', {
        ...audit,
        commits: scan.commits.size,
        findings: scan.findings.length,
      });
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: secretScanRefusalMessage(scan.findings),
      });
    }
    const after = await fj.setSourceRepoPrivate(t.slug, false);
    if (after === 'missing')
      throw new TRPCError({ code: 'NOT_FOUND', message: NO_SOURCE_REPO_MESSAGE });
    if (after.private)
      throw new TRPCError({ code: 'PRECONDITION_FAILED', message: SOURCE_PUBLISH_FORK_MESSAGE });

    // A developer's `git push` takes no lock: scan whatever landed between the scan and the flip.
    const late = await scanSourceRepoHistory(t.slug, scan.commits).catch(async (err) => {
      await fj.setSourceRepoPrivate(t.slug, true);
      throw err;
    });
    if (late.findings.length) {
      await fj.setSourceRepoPrivate(t.slug, true);
      log('warning', 'refused: secret scan after the flip; private again', {
        ...audit,
        findings: late.findings.length,
      });
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: secretScanRefusalMessage(late.findings),
      });
    }
    await writeListingLink(t.listingId, t.url, t.url);
    log('info', 'published', { ...audit, commits: late.commits.size });
    return { public: true, url: t.url, changed: true };
  });
  if (!result) throw new TRPCError({ code: 'CONFLICT', message: SOURCE_PUBLISH_BUSY_MESSAGE });
  return result;
}

/** Make the app's source repo private again and clear its Source link. Idempotent. */
export async function unpublishAppSource(args: {
  appListingId: string;
  actor: SourcePublishActor;
}): Promise<SourcePublishResult> {
  const t = await resolveTarget(args.appListingId, args.actor);
  const audit = {
    slug: t.slug,
    appListingId: t.listingId,
    actorUserId: args.actor.id,
    role: t.role,
  };
  const result = await withSourceRepoLock(t.slug, async (): Promise<SourcePublishResult> => {
    const fj = await forgejo();
    const before = await fj.getSourceRepoVisibility(t.slug);
    const after = await fj.setSourceRepoPrivate(t.slug, true);
    if (after !== 'missing' && !after.private)
      throw new Error(`source repo ${t.slug} is still public after the change`);
    if ((await readListingSourceRepoUrl(t.listingId, dbWrite)).available)
      await writeListingLink(t.listingId, t.url, null);
    log('info', 'unpublished', audit);
    return { public: false, url: null, changed: !!before && !before.private };
  });
  if (!result) throw new TRPCError({ code: 'CONFLICT', message: SOURCE_PUBLISH_BUSY_MESSAGE });
  return result;
}

export type SourcePublishState = {
  /** The app has a source repo on the platform git host that this listing's app governs. */
  hasSourceRepo: boolean;
  /** `null` when the git host could not be asked. */
  isPublic: boolean | null;
  /** The listing's Source link is this repo. */
  linked: boolean;
  url: string | null;
  /** The listing is live, so the repo may be published. */
  canPublish: boolean;
};

/** What the listing's Source panel shows. Same access as the two operations. */
export async function getAppSourcePublishState(args: {
  appListingId: string;
  actor: SourcePublishActor;
}): Promise<SourcePublishState> {
  let t: Target;
  try {
    t = await resolveTarget(args.appListingId, args.actor);
  } catch (err) {
    if (err instanceof TRPCError && err.code === 'NOT_FOUND')
      return { hasSourceRepo: false, isPublic: null, linked: false, url: null, canPublish: false };
    throw err;
  }
  const [visibility, column] = await Promise.all([
    forgejo()
      .then((fj) => fj.getSourceRepoVisibility(t.slug))
      .catch(() => undefined),
    readListingSourceRepoUrl(t.listingId, dbRead),
  ]);
  return {
    hasSourceRepo: visibility !== null,
    // `undefined`: the git host did not answer.
    isPublic: visibility === undefined ? null : visibility !== null && !visibility.private,
    linked: column.value === t.url,
    url: t.url,
    canPublish: t.status === 'approved',
  };
}

/**
 * A ban: every source repo the user owns (an unbound one of theirs, or one bound to an app block
 * they own) is made private again and its listing's Source link cleared. Best-effort per repo;
 * returns how many repos it set private.
 */
export async function makeSourceReposPrivateForUser(userId: number): Promise<number> {
  let rows: Array<{ slug: string; listingId: string | null }>;
  try {
    rows = (await dbWrite.$queryRaw`SELECT sr."slug", al."id" AS "listingId"
        FROM "app_source_repos" sr
        LEFT JOIN "app_blocks" ab ON ab."id" = sr."app_block_id"
        LEFT JOIN "OauthClient" oc ON oc."id" = ab."app_id"
        LEFT JOIN "app_listings" al ON al."app_block_id" = ab."id" AND al."kind" = 'onsite'
      WHERE (sr."app_block_id" IS NULL AND sr."owner_user_id" = ${userId})
         OR oc."userId" = ${userId}`) as Array<{ slug: string; listingId: string | null }>;
  } catch (err) {
    if (isMissingTableError(err)) return 0;
    throw err;
  }
  const fj = await forgejo();
  let changed = 0;
  for (const { slug, listingId } of rows) {
    try {
      const after = await fj.setSourceRepoPrivate(slug, true);
      if (after !== 'missing') changed += 1;
      const url = platformSourceRepoUrl(platformSourceRepoFor(slug));
      if (listingId && url && (await readListingSourceRepoUrl(listingId, dbWrite)).available)
        await writeListingLink(listingId, url, null);
    } catch (err) {
      log('error', 'ban: making a source repo private failed', {
        slug,
        userId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  log('info', 'ban: source repos made private', { userId, repos: rows.length, changed });
  return changed;
}
