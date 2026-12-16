import type { Prisma } from '@prisma/client';
import { NsfwLevel } from '~/server/common/enums';
import { semanticImageCsamFlaggedText } from '~/server/services/semantic-image-flags.sql';
import { OWNER_ONLY_LISTING_AVAILABILITY } from '~/server/utils/listing-availability';

/**
 * Which 3D models are listed to someone other than the owner or a moderator. Status is not part of
 * it: each caller filters status itself. The 3D feed applies `model3dListedToOthersWhere` when the
 * viewer cannot see drafts; the semantic search applies this SQL text. model3d-listing.parity.test.ts
 * holds the two to the same rows.
 */
export const model3dListedToOthersText = ({ m = 'm', u = 'u' } = {}) =>
  `(NOT ${m}.unlisted AND NOT ${m}."tosViolation"
  AND ${m}.availability != '${OWNER_ONLY_LISTING_AVAILABILITY}'
  AND ${u}."bannedAt" IS NULL AND ${u}."deletedAt" IS NULL)`;

/** The part of the rule a single-model read applies: an unlisted model stays reachable by its link. */
export const model3dReachableByIdWhere = {
  tosViolation: false,
  availability: { not: OWNER_ONLY_LISTING_AVAILABILITY },
  user: { bannedAt: null, deletedAt: null },
} satisfies Prisma.Model3DWhereInput;

export const model3dListedToOthersWhere = {
  unlisted: false,
  ...model3dReachableByIdWhere,
} satisfies Prisma.Model3DWhereInput;

/**
 * Which 3D models the semantic search may return, over "Model3D" `m` and its owner "User" `u`.
 * The vector is the thumbnail, so it must be the owner's own and pass the same gates. The
 * event-engine's MODEL3D_ELIGIBLE_SQL is its copy, held to it by model3d-eligibility.parity.test.ts.
 */
export const model3dSemanticEligibleText = ({ m = 'm', u = 'u' } = {}) =>
  `(${m}.status = 'Published' AND ${m}."deletedAt" IS NULL AND ${m}."nsfwLevel" NOT IN (0, ${
    NsfwLevel.Blocked
  })
  AND ${model3dListedToOthersText({ m, u })}
  AND NOT ${m}.minor AND NOT ${m}.poi AND ${m}.availability = 'Public'
  AND EXISTS (SELECT 1 FROM "Image" ti WHERE ti.id = ${m}."thumbnailImageId"
    AND ti.ingestion = 'Scanned' AND ti."needsReview" IS NULL AND NOT ti."tosViolation"
    AND ti."blockedFor" IS NULL AND ti."nsfwLevel" NOT IN (0, ${NsfwLevel.Blocked})
    AND ti."userId" = ${m}."userId" AND NOT ti.minor AND NOT ti."acceptableMinor" AND NOT ti.poi
    AND NOT ${semanticImageCsamFlaggedText('ti')}))`;

/**
 * The level of 3D model `m`'s thumbnail `ti`, which the models3d search gate requires apart from
 * the model's: the vector is the thumbnail. The event-engine's MODEL3D_THUMBNAIL_LEVEL_SQL is its
 * copy, pinned by the same parity test.
 */
export const model3dThumbnailLevelText = ({ ti = 'ti' } = {}) => `${ti}."nsfwLevel"`;
