import type { Prisma, PrismaClient } from '@prisma/client';
import type { SourceRepoReadClient } from '~/server/services/blocks/app-listing-source-repo.service';
import type {
  IssueTrackerReadClient,
  IssueTrackerWriteClient,
} from '~/server/services/blocks/app-listing-issue-tracker.service';

/**
 * The pre-approval draft listing a FIRST approve of `slug` transitions in place and rates
 * from the request's manifest (`approveRequest`, 3b-transition). Owner-scoped: a draft
 * another user holds on the same slug is never adopted.
 */
export function draftTransitionWhere(args: { slug: string; submittedByUserId: number }) {
  return {
    slug: args.slug,
    kind: 'onsite',
    appBlockId: null,
    status: 'draft',
    userId: args.submittedByUserId,
  } satisfies Prisma.AppListingWhereInput;
}

/**
 * The request statuses whose UNKEYED first version (no AppBlock until approve) still has a
 * pre-approval draft to report on: pending, rejected (the draft stays for a resubmit) and
 * withdrawn (a withdraw keeps the draft).
 */
export const FIRST_VERSION_DRAFT_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'rejected',
  'withdrawn',
]);

/** Whether a publish-request row reads its first version's pre-approval draft. */
export function readsFirstVersionDraft(row: {
  status: string;
  appBlock?: { id?: string | null } | null;
}): boolean {
  return !row.appBlock?.id && FIRST_VERSION_DRAFT_STATUSES.has(row.status);
}

/**
 * The caller's pre-approval drafts for `rows` that {@link readsFirstVersionDraft}, by slug, read
 * with {@link draftTransitionWhere} (the listing approve would transition). A row whose draft
 * is gone (purged, superseded by another user's claim, or already approved) has no entry.
 */
export async function readFirstVersionDrafts<T extends { slug?: string | null }>(
  db: Pick<PrismaClient, 'appListing'>,
  {
    userId,
    rows,
    select,
  }: {
    userId: number;
    rows: readonly { slug: string; status: string; appBlock?: { id?: string | null } | null }[];
    select: Prisma.AppListingSelect;
  }
): Promise<Map<string, T>> {
  const slugs = [...new Set(rows.filter(readsFirstVersionDraft).map((r) => r.slug))];
  const bySlug = new Map<string, T>();
  if (!slugs.length) return bySlug;
  const drafts = (await db.appListing.findMany({
    where: { OR: slugs.map((slug) => draftTransitionWhere({ slug, submittedByUserId: userId })) },
    select: { ...select, slug: true },
  })) as unknown as T[];
  for (const d of drafts) if (d.slug) bySlug.set(d.slug, d);
  return bySlug;
}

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
 * create, best-effort.
 *
 * Throws what the create throws (a lost slug race is a P2002): the caller decides what that means.
 * Returns the new listing's id.
 */
export async function createOnsiteDraftListing(
  db: Pick<PrismaClient, 'appListing'> &
    SourceRepoReadClient &
    IssueTrackerReadClient &
    IssueTrackerWriteClient,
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
  const [{ buildListingScalarSync, buildListingIssueTrackerSync }, { newAppListingId }] =
    await Promise.all([
      import('~/server/services/blocks/app-listing-mapper'),
      import('~/server/utils/app-block-ids'),
    ]);
  const { sourceRepoAvailable, issueTrackerAvailable } = await probeDraftLinkColumns(db, slug);
  const scalars = buildListingScalarSync({
    manifest,
    blockId: slug,
    category: typeof manifest.category === 'string' ? manifest.category : null,
    sourceRepoAvailable,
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
      ...(scalars.sourceRepoUrl !== undefined ? { sourceRepoUrl: scalars.sourceRepoUrl } : {}),
      // Approve re-syncs the rating authoritatively from the AppBlock; SFW so an omitted rating
      // is never mature. Drives the asset NSFW-scan threshold while pending.
      contentRating: typeof manifest.contentRating === 'string' ? manifest.contentRating : 'g',
      appBlockId: null,
      userId,
    },
    select: { id: true },
  });
  const tracker = buildListingIssueTrackerSync({ manifest, issueTrackerAvailable });
  if (tracker.write && tracker.value !== null) {
    const { writeIssueTrackerBestEffort, writeListingIssueTrackerUrl } = await import(
      '~/server/services/blocks/app-listing-issue-tracker.service'
    );
    const value = tracker.value;
    await writeIssueTrackerBestEffort(`${logAs} ${slug}`, () =>
      writeListingIssueTrackerUrl(db, id, value)
    );
  }
  return id;
}

/**
 * Which manual-apply link columns the draft may name. Each probe that THROWS (a transient fault,
 * not a missing column) reads as `false`: at draft mint an omitted link is harmless — approve
 * re-syncs both from the manifest — whereas a throw here would cost the author the whole draft.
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
        `[draft listing] ${name} column probe failed (slug=${slug}); the draft is minted without ` +
          `that link and approve writes it: ${err instanceof Error ? err.message : String(err)}`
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
