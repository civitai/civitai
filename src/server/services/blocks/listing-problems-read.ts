import type { PrismaClient } from '@prisma/client';
import type { ListingProblem, ListingProblemRow } from '~/server/services/blocks/listing-problems';

/**
 * THE read of one store listing's problems for what a submission would publish: its scan states
 * and trust links read from the database, then `computeListingProblems` over `listingProblemInput`.
 * App Assistant's checklist (`readAssistantListing`) and the submit's readiness answer
 * (`submitVersion`) both call it, so the same row and manifest give the same problems on both.
 * Its own module rather than `listing-problems.ts`, which is PURE (it imports no database code).
 *
 * The two callers differ in two ways, each a parameter here:
 *  - `text`: where the description and tagline come from. `'row'` (the submit: the listing as it
 *    stands) or `'manifest'` (App Assistant: the manifest the next submission carries, which the
 *    approve writes; the category stays the row's when it has one, as the approve keeps it).
 *  - `appRating`: the rating the app declares, as each caller knows it.
 *
 * Links: an on-site listing's `repository` / `bugs` are manifest-governed, so with a `manifest`
 * they are judged on it; without one, and for an off-site listing, on the row. A link whose column
 * this database lacks is unknown (no nudge), never missing.
 */
export async function readListingProblems(
  db: Pick<PrismaClient, 'appListingScreenshot' | 'image' | '$queryRaw'>,
  args: {
    row: ListingProblemRow & {
      id: string;
      kind: string | null;
      iconId?: number | null;
      coverId?: number | null;
    };
    slug: string;
    manifest: Record<string, unknown> | null;
    text: 'row' | 'manifest';
    appRating: string | null;
  }
): Promise<ListingProblem[]> {
  const { row, slug, manifest, text, appRating } = args;
  const [
    { computeListingProblems, listingProblemInput, listingProblemLinksFrom },
    { loadListingAssetScansBatch },
    { readListingProblemLinkMaps },
    {
      resolveListingDescription,
      resolveListingIssueTracker,
      resolveListingSourceRepo,
      resolveListingTagline,
    },
    { platformSourceRepoFor },
  ] = await Promise.all([
    import('~/server/services/blocks/listing-problems'),
    import('~/server/services/blocks/listing-asset-scans'),
    import('~/server/services/blocks/app-listing-issue-tracker.service'),
    import('~/server/services/blocks/app-listing-mapper'),
    import('~/server/services/blocks/platform-source-link'),
  ]);
  const [scans, linkMaps] = await Promise.all([
    loadListingAssetScansBatch(
      [{ id: row.id, iconId: row.iconId ?? null, coverId: row.coverId ?? null }],
      db as never
    ),
    readListingProblemLinkMaps([row.id], db as never),
  ]);
  const kind = row.kind === 'offsite' ? 'offsite' : 'onsite';
  const links =
    kind === 'onsite' && manifest
      ? {
          sourceRepoUrl: linkMaps.sourceRepoUrls.has(row.id)
            ? resolveListingSourceRepo(manifest, {
                current: linkMaps.sourceRepoUrls.get(row.id) ?? null,
                repo: platformSourceRepoFor(slug),
              })
            : undefined,
          issueTrackerUrl: linkMaps.issueTrackerUrls.has(row.id)
            ? resolveListingIssueTracker(manifest)
            : undefined,
        }
      : listingProblemLinksFrom(row.id, linkMaps);
  const manifestCategory =
    typeof manifest?.category === 'string' && manifest.category.trim()
      ? manifest.category.trim()
      : null;
  const judged =
    text === 'manifest' && manifest
      ? {
          ...row,
          description: resolveListingDescription(manifest),
          tagline: resolveListingTagline(manifest),
          category: row.category ?? manifestCategory,
        }
      : row;
  return computeListingProblems(
    listingProblemInput(judged, {
      kind,
      appRating,
      assetScans: scans.get(row.id) ?? [],
      links,
    })
  ).problems;
}
