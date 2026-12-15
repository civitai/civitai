import type { PrismaClient } from '@prisma/client';
import type { SourceRepoReadClient } from '~/server/services/blocks/app-listing-source-repo.service';
import type {
  IssueTrackerReadClient,
  IssueTrackerWriteClient,
} from '~/server/services/blocks/app-listing-issue-tracker.service';

/** What the draft create and the reused draft's link sync read and write. */
type DraftListingDb = Pick<PrismaClient, 'appListing'> &
  SourceRepoReadClient &
  IssueTrackerReadClient &
  IssueTrackerWriteClient;

/**
 * THE ONE create of an on-site pre-approval DRAFT store listing (the draft made at a first
 * submit, or by App Assistant before it): kind
 * `onsite`, status `draft`, no backing AppBlock until approve, owned by `userId`, its text,
 * category and links taken from the app's block.manifest.json (manifest-governed: approve
 * re-syncs all of them) and its rating seeded from it (SFW when it declares none). Both the
 * submit (`submitVersion`) and App Assistant (`readAssistantListing`, before the submit) make
 * the draft through here, so the two cannot drift.
 *
 * The `repository` / `bugs` links live in manual-apply columns: each is probed first, and a probe
 * that cannot answer reads as "absent", so the link is left for approve's re-sync rather than
 * failing the create. `issue_tracker_url` is a no-type column, written by raw SQL after the
 * create, best-effort. The links are resolved by {@link resolveDraftLinks}, the same resolution a
 * later submit that REUSES the draft applies through {@link syncOnsiteDraftLinks}.
 *
 * Throws what the create throws (a lost slug race is a P2002): the caller decides what that means.
 * Returns the new listing's id.
 */
export async function createOnsiteDraftListing(
  db: DraftListingDb,
  {
    slug,
    manifest,
    userId,
    logAs,
  }: {
    slug: string;
    manifest: Record<string, unknown>;
    userId: number;
    /** Who made it, for the best-effort link write's log line (`submit draft`, `assistant draft`). */
    logAs: string;
  }
): Promise<string> {
  const [{ buildListingScalarSync }, { newAppListingId }] = await Promise.all([
    import('~/server/services/blocks/app-listing-mapper'),
    import('~/server/utils/app-block-ids'),
  ]);
  const links = await resolveDraftLinks(db, { slug, manifest });
  // The text only: the links come from `resolveDraftLinks` (`sourceRepoAvailable` defaults to
  // false, so this leaves `sourceRepoUrl` out).
  const scalars = buildListingScalarSync({
    manifest,
    blockId: slug,
    category: typeof manifest.category === 'string' ? manifest.category : null,
  });
  const id = newAppListingId();
  await db.appListing.create({
    data: {
      id,
      kind: 'onsite',
      status: 'draft',
      slug,
      name: scalars.name,
      tagline: scalars.tagline,
      description: scalars.description,
      category: scalars.category,
      // Absent (not null) when the column is unavailable — see `buildListingScalarSync`.
      ...(links.sourceRepoUrl !== undefined ? { sourceRepoUrl: links.sourceRepoUrl } : {}),
      // Approve re-syncs the rating authoritatively from the AppBlock; SFW so an omitted rating
      // is never mature. Drives the asset NSFW-scan threshold while pending.
      contentRating: typeof manifest.contentRating === 'string' ? manifest.contentRating : 'g',
      appBlockId: null,
      userId,
    },
    select: { id: true },
  });
  // A new row's link is already NULL: only a value needs writing.
  if (links.issueTracker.write && links.issueTracker.value !== null) {
    const { writeIssueTrackerBestEffort, writeListingIssueTrackerUrl } = await import(
      '~/server/services/blocks/app-listing-issue-tracker.service'
    );
    const value = links.issueTracker.value;
    await writeIssueTrackerBestEffort(`${logAs} ${slug}`, () =>
      writeListingIssueTrackerUrl(db, id, value)
    );
  }
  return id;
}

/**
 * Apply the manifest's `repository` / `bugs` links to `userId`'s EXISTING pre-approval draft of
 * `slug` — the draft a submit reuses (kept after a withdraw or reject, or made earlier by App
 * Assistant). Without it that draft shows the links of the manifest it was minted from until
 * approve re-syncs them. Same resolution and column probes as {@link createOnsiteDraftListing}:
 * a link the manifest dropped is CLEARED, and a column that is unavailable is not named.
 *
 * Each write is scoped to the submitter's pre-approval draft (`ownPreApprovalDraftWhere` and its
 * SQL twin), so a row approved or taken over in between is never written. Links only: the
 * name/tagline/description/category/rating of a reused draft stay as minted until approve.
 *
 * The issue-tracker write is best-effort (logged, never thrown); the source-repo write throws what
 * it throws, so the caller decides — `submitVersion` logs and carries on.
 */
export async function syncOnsiteDraftLinks(
  db: DraftListingDb,
  {
    slug,
    manifest,
    userId,
    logAs,
  }: {
    slug: string;
    manifest: Record<string, unknown>;
    userId: number;
    /** Who synced it, for the best-effort link write's log line. */
    logAs: string;
  }
): Promise<void> {
  const links = await resolveDraftLinks(db, { slug, manifest });
  if (links.issueTracker.write) {
    const { writeIssueTrackerBestEffort, writeOwnPreApprovalDraftIssueTrackerUrl } = await import(
      '~/server/services/blocks/app-listing-issue-tracker.service'
    );
    const value = links.issueTracker.value;
    await writeIssueTrackerBestEffort(`${logAs} ${slug}`, () =>
      writeOwnPreApprovalDraftIssueTrackerUrl(db, { slug, userId }, value)
    );
  }
  if (links.sourceRepoUrl !== undefined) {
    const { ownPreApprovalDraftWhere } = await import(
      '~/server/services/blocks/draft-listing-reservation'
    );
    await db.appListing.updateMany({
      where: ownPreApprovalDraftWhere({ slug, userId }),
      data: { sourceRepoUrl: links.sourceRepoUrl },
    });
  }
}

/**
 * The manifest's links as a draft stores them, each only when its column is available:
 * `sourceRepoUrl` is ABSENT (not null) when that column is unavailable, and `issueTracker` says
 * whether to write at all. `null` means "the manifest has none": clear it.
 */
async function resolveDraftLinks(
  db: SourceRepoReadClient & IssueTrackerReadClient,
  { slug, manifest }: { slug: string; manifest: Record<string, unknown> }
): Promise<{
  sourceRepoUrl?: string | null;
  issueTracker: { write: false } | { write: true; value: string | null };
}> {
  const { buildListingScalarSync, buildListingIssueTrackerSync } = await import(
    '~/server/services/blocks/app-listing-mapper'
  );
  const { sourceRepoAvailable, issueTrackerAvailable } = await probeDraftLinkColumns(db, slug);
  const { sourceRepoUrl } = buildListingScalarSync({
    manifest,
    blockId: slug,
    category: null,
    sourceRepoAvailable,
  });
  return {
    ...(sourceRepoUrl !== undefined ? { sourceRepoUrl } : {}),
    issueTracker: buildListingIssueTrackerSync({ manifest, issueTrackerAvailable }),
  };
}

/**
 * Which manual-apply link columns the draft may name. Each probe that THROWS (a transient fault,
 * not a missing column) reads as `false`: an omitted link is harmless — approve re-syncs both
 * from the manifest — whereas a throw here would cost the author the whole draft (at mint) or a
 * log line in place of the other link (at a reuse).
 */
async function probeDraftLinkColumns(
  db: SourceRepoReadClient & IssueTrackerReadClient,
  slug: string
): Promise<{ sourceRepoAvailable: boolean; issueTrackerAvailable: boolean }> {
  const [{ isSourceRepoColumnAvailable }, { isIssueTrackerColumnAvailable }] = await Promise.all([
    import('~/server/services/blocks/app-listing-source-repo.service'),
    import('~/server/services/blocks/app-listing-issue-tracker.service'),
  ]);
  const probe = async (name: string, run: () => Promise<boolean>) => {
    try {
      return await run();
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(
        `[draft listing] ${name} column probe failed (slug=${slug}); that link is not written ` +
          `to the draft and approve writes it: ${err instanceof Error ? err.message : String(err)}`
      );
      return false;
    }
  };
  const [sourceRepoAvailable, issueTrackerAvailable] = await Promise.all([
    probe('source_repo_url', () => isSourceRepoColumnAvailable(db)),
    probe('issue_tracker_url', () => isIssueTrackerColumnAvailable(db)),
  ]);
  return { sourceRepoAvailable, issueTrackerAvailable };
}
