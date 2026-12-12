import { Prisma } from '@prisma/client';
import { NsfwLevel } from '~/server/common/enums';
import {
  imageNotRestrictedSql,
  imageReviewedSql,
  pendingOthersImageConditions,
} from '~/server/common/image-visibility';
import { resolveFeedAddonExclusions } from '~/server/services/blocked-browsing-tags.service';
import { minorContentRestrictedSql } from '~/server/utils/minor-content-gate.sql';
import { ArticleStatus, ModelModifier, ModelStatus } from '~/shared/utils/prisma/enums';

/** The viewer-dependent image drops of the review listing, from `resolveReviewQueueExclusions`. */
export type ReviewQueueExclusions = {
  /** The reviewer, when the listing reads as them (`asOwner`): their own images are exempt. */
  viewerId?: number;
  /** A moderator view: the listing applies none of these drops. */
  isModerator: boolean;
  disableMinor: boolean;
  disablePoi: boolean;
  excludedTagIds: number[];
};

/**
 * The exclusions `getAllImages` applies to the review listing for this viewer at `levels`, resolved
 * by the same code the listing's `enforceBlockedBrowsingTags` runs.
 */
export async function resolveReviewQueueExclusions({
  levels,
  viewerId,
  isModerator,
}: {
  levels: number;
  viewerId?: number;
  isModerator: boolean;
}): Promise<ReviewQueueExclusions> {
  const { disableMinor, disablePoi, excludedTagIds } = await resolveFeedAddonExclusions({
    browsingLevel: levels,
    viewer: { id: viewerId, isModerator },
  });
  return { viewerId, isModerator, disableMinor, disablePoi, excludedTagIds };
}

// Over `Image` rv_i joined to its `Post` rv_ip: the clauses `getAllImages` builds from the same
// values, each exempting the viewer's own image as the listing does.
const reviewImageExclusionsSql = ({
  viewerId,
  isModerator,
  disableMinor,
  disablePoi,
  excludedTagIds,
}: ReviewQueueExclusions) => {
  if (isModerator) return Prisma.sql`TRUE`;
  const own = (owner: Prisma.Sql) =>
    viewerId ? Prisma.sql` OR ${owner} = ${viewerId}` : Prisma.empty;
  const clauses = [
    Prisma.sql`(NOT ${minorContentRestrictedSql({
      minor: Prisma.sql`COALESCE(rv_i."minor", FALSE)`,
      nsfwLevel: Prisma.sql`rv_i."nsfwLevel"`,
    })}${own(Prisma.sql`rv_i."userId"`)})`,
  ];
  if (disableMinor)
    clauses.push(Prisma.sql`(rv_i."minor" != TRUE${own(Prisma.sql`rv_i."userId"`)})`);
  if (disablePoi) clauses.push(Prisma.sql`(rv_i."poi" != TRUE${own(Prisma.sql`rv_ip."userId"`)})`);
  if (excludedTagIds.length)
    clauses.push(Prisma.sql`(NOT EXISTS (
      SELECT 1 FROM "TagsOnImageDetails" rv_toi
      WHERE rv_toi."imageId" = rv_i.id
        AND rv_toi."tagId" IN (${Prisma.join([...new Set(excludedTagIds)])})
        AND rv_toi."disabled" = FALSE
    )${own(Prisma.sql`rv_i."userId"`)})`);
  return Prisma.join(clauses, ' AND ');
};

/**
 * Whether a collection item's target would survive the review queue's hydration, as SQL over a
 * `CollectionItem` aliased `ci`. Shared by the queue's `forReview` read and both pending counts, so
 * a badge cannot count items the queue never shows.
 *
 * `getCollectionItemsByCollectionId` hydrates REVIEW rows through the feed services as the reviewer
 * at the request's `browsingLevel`, and drops every row whose target does not come back. The review
 * page asks for every level, which the domain cap holds to PG/PG-13 on the SFW site, so `levels` is
 * that ceiling: a badge on civitai.com must not count mature items only civitai.red can show. Each branch mirrors the clauses that decide that:
 * - Model: `getModelsRaw` reads `ModelMetric`'s denormalized status/mode/nsfwLevel (Published, not
 *   Archived) and leaves out Private models; it also leaves out TakenDown for all but the owner and
 *   moderators, which this count drops for everyone.
 * - Image: `getAllImages` with `pending` and `reviewCollectionId` keeps the collection's unrated
 *   and `acceptableMinor` images only when their uploader submitted them, with the same image and
 *   post filters as any read of the image.
 * - Post: `getPostsInfinite` without a `username` keeps published posts that are neither Private nor
 *   removed for a ToS violation (the rule's owner: post-detail-access.ts).
 * - Article: `getArticles` requires Published with a publish date, and a finished scan.
 * - Model3D: no branch. The queue never selects `model3dId`, so it shows none of them.
 *
 * No browsing level includes the top level bit, so a target rated only at it never hydrates and is not
 * counted either. Only images keep nsfwLevel 0 (`pending`). A rated image must also pass the ingestion
 * check every read applies (`imageReviewedSql`), so a rated image the public reads would not show
 * stays out of the queue.
 * The CASE order is hydration's: a row with two target columns is judged by the first one only.
 *
 * The image branch also applies `exclusions`, the viewer-dependent drops `getAllImages` makes: the
 * minor content rule and the browsing-settings addons `enforceBlockedBrowsingTags` resolves for the
 * request level. Resolve them with `resolveReviewQueueExclusions`, which runs the listing's own
 * resolution. `collection-review-count-parity.pglite.test.ts` runs the counts and the real listing
 * over the same rows and fails when they disagree.
 *
 * NOT mirrored: drops made after the SQL in hydration (a model with no published version or no
 * images, a post with no images), the browsing-settings exclusions for models, posts and
 * articles, the song gate for a viewer without music access, and the hidden-content filters the
 * client sends. The queue can show fewer items than the count for these.
 */
export const reviewQueueVisibleTargetSql = (
  levels: number,
  exclusions: ReviewQueueExclusions
) => Prisma.sql`(CASE
  WHEN ci."modelId" IS NOT NULL THEN EXISTS (
    SELECT 1 FROM "ModelMetric" rv_mm
    WHERE rv_mm."modelId" = ci."modelId"
      AND rv_mm."status" = ${ModelStatus.Published}::"ModelStatus"
      AND (rv_mm."nsfwLevel" & ${levels}) != 0
      AND (rv_mm."mode" IS NULL OR rv_mm."mode" NOT IN (
        ${ModelModifier.Archived}::"ModelModifier", ${ModelModifier.TakenDown}::"ModelModifier"
      ))
      AND rv_mm."availability" != 'Private'::"Availability"
  )
  WHEN ci."postId" IS NOT NULL THEN EXISTS (
    SELECT 1 FROM "Post" rv_p
    WHERE rv_p.id = ci."postId"
      AND rv_p."publishedAt" <= now()
      AND rv_p."availability" != 'Private'::"Availability"
      AND NOT rv_p."tosViolation"
      AND (rv_p."nsfwLevel" & ${levels}) != 0
  )
  WHEN ci."imageId" IS NOT NULL THEN EXISTS (
    SELECT 1 FROM "Image" rv_i
    JOIN "Post" rv_ip ON rv_ip.id = rv_i."postId"
    WHERE rv_i.id = ci."imageId"
      AND ((rv_i."nsfwLevel" & ${levels}) != 0 OR rv_i."nsfwLevel" = 0)
      AND ${imageNotRestrictedSql({ alias: 'rv_i' })}
      AND (rv_i."nsfwLevel" = 0 OR ${imageReviewedSql('rv_i')})
      AND rv_i."needsReview" IS NULL
      AND ((rv_i."nsfwLevel" != 0 AND NOT rv_i."acceptableMinor") OR ci."addedById" = rv_i."userId")
      AND rv_i."ingestion" != 'Blocked'::"ImageIngestionStatus"
      AND rv_i."blockedFor" IS NULL
      AND rv_ip."availability" != 'Private'::"Availability"
      AND rv_ip."publishedAt" <= now()
      AND rv_ip."metadata"->>'unpublishedAt' IS NULL
      AND ${reviewImageExclusionsSql(exclusions)}
  )
  WHEN ci."articleId" IS NOT NULL THEN EXISTS (
    SELECT 1 FROM "Article" rv_a
    WHERE rv_a.id = ci."articleId"
      AND rv_a."status" = ${ArticleStatus.Published}::"ArticleStatus"
      AND rv_a."publishedAt" IS NOT NULL
      AND rv_a."ingestion" = 'Scanned'::"ArticleIngestionStatus"
      AND rv_a."availability" != 'Private'::"Availability"
      AND (rv_a."nsfwLevel" & ${levels}) != 0
  )
  ELSE false
END)`;

type ReviewViewer = { collectionId: number; userId: number };

// `i` is a REVIEW or REJECTED submission of the collection, added by the image's own uploader, and
// the viewer owns the collection or has MANAGE on it.
const reviewSubmissionSql = ({ collectionId, userId }: ReviewViewer) => Prisma.sql`EXISTS (
  SELECT 1 FROM "CollectionItem" rci
  JOIN "Collection" rc ON rc.id = rci."collectionId"
  WHERE rci."imageId" = i.id
    AND rci."collectionId" = ${collectionId}
    AND rci."status" IN ('REVIEW', 'REJECTED')
    AND rci."addedById" = i."userId"
    AND (rc."userId" = ${userId} OR EXISTS (
      SELECT 1 FROM "CollectionContributor" rcc
      WHERE rcc."collectionId" = rc.id AND rcc."userId" = ${userId}
        AND rcc."permissions" && ARRAY['MANAGE']::"CollectionContributorPermission"[]
    ))
)`;

/**
 * Reviewed (`imageReviewedSql`) images that are REVIEW or REJECTED submissions of the collection by
 * their uploader, visible to its owner or a MANAGE contributor before they are rated.
 */
export const reviewCollectionImageSql = (viewer: ReviewViewer) =>
  Prisma.sql`(i."nsfwLevel" = 0 AND ${imageReviewedSql()} AND ${reviewSubmissionSql(viewer)})`;

/**
 * `getAllImages`' `pending` filter for a signed-in non-moderator, over `Image` aliased `i` joined to
 * its `Post` aliased `p`. Another user's image must pass the same checks as any read of it: not
 * awaiting review, rated within `browsingLevel`, reviewed (`imageReviewedSql`), and not
 * `acceptableMinor`. The viewer's own images are exempt from the needsReview, reviewed and
 * `acceptableMinor` checks, and from the level check only while unrated.
 *
 * Two widenings, both scoped to collections the viewer manages:
 * - a post in a collection they MANAGE shows its rated, reviewed images above `browsingLevel`
 *   (never unrated or Blocked ones);
 * - with the server-set `reviewCollectionId`, that collection's REVIEW and REJECTED submissions by
 *   their uploader show unrated once reviewed (`imageReviewedSql`), and `acceptableMinor` ones
 *   show too, so a judge can reject them. That exception does not reach above `browsingLevel`.
 */
export const pendingViewerImageSql = ({
  userId,
  browsingLevel,
  reviewCollectionId,
}: {
  userId: number;
  browsingLevel: number;
  reviewCollectionId?: number;
}) => {
  const own = Prisma.sql`i."userId" = ${userId}`;
  const review = reviewCollectionId ? { collectionId: reviewCollectionId, userId } : undefined;
  // `userId` must be the id of a request that carries the owner's view: their held images show.
  const others = pendingOthersImageConditions(userId, {
    acceptableMinorAlso: review ? reviewSubmissionSql(review) : undefined,
    ownerSeesHeld: true,
  });
  return Prisma.sql`(${Prisma.join(others, ' AND ')}
    AND ((i."nsfwLevel" & ${browsingLevel}) != 0 OR (i."nsfwLevel" = 0 AND ${own}) OR (p."collectionId" IS NOT NULL AND i."nsfwLevel" NOT IN (0, ${
    NsfwLevel.Blocked
  }) AND (i."acceptableMinor" = FALSE OR ${own}) AND EXISTS (SELECT 1 FROM "CollectionContributor" cc WHERE cc."permissions" && ARRAY['MANAGE']::"CollectionContributorPermission"[] AND cc."collectionId" = p."collectionId" AND cc."userId" = ${userId}))${
    review ? Prisma.sql` OR ${reviewCollectionImageSql(review)}` : Prisma.empty
  }))`;
};
