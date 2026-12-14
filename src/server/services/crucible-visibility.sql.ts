import { Prisma } from '@prisma/client';
import { NsfwLevel } from '~/server/common/enums';
import {
  coverCoreSql,
  coverCoreWhere,
  hasBlockMarkerSql,
  isCoverCore,
} from '~/server/common/image-visibility';
import {
  CrucibleIngestionStatus,
  CrucibleStatus,
  ImageIngestionStatus,
} from '~/shared/utils/prisma/enums';

/**
 * Crucible `c` and its cover `i` have both passed their scans, and the cover is rated, neither in
 * review nor a ToS violation: every list surface requires it.
 */
export const crucibleScannedSql = Prisma.sql`c.ingestion = ${CrucibleIngestionStatus.Scanned}::"CrucibleIngestionStatus"
  AND i.ingestion = ${ImageIngestionStatus.Scanned}::"ImageIngestionStatus"
  AND i."nsfwLevel" NOT IN (0, ${NsfwLevel.Blocked}) AND i."needsReview" IS NULL AND NOT i."tosViolation"`;

/**
 * A cover `i` that list surfaces may show any viewer: the image rules every cover passes, the
 * minor rule as the image feed applies it, and not POI. `crucibleCoverListedWhere` is its Prisma
 * twin: change both together.
 */
export const crucibleCoverListedSql = Prisma.sql`${coverCoreSql('minorContent')} AND NOT i.poi`;

/**
 * The cover half of crucibleScannedSql and crucibleCoverListedSql, as a Prisma filter on the
 * crucible's `image`.
 */
export const crucibleCoverListedWhere = {
  AND: [
    { ingestion: ImageIngestionStatus.Scanned },
    ...coverCoreWhere('minorContent'),
    { poi: false },
  ],
} satisfies Prisma.ImageWhereInput;

/** `crucibleCoverListedWhere` over a cover already read. */
export const isCrucibleCoverListed = (
  image: Parameters<typeof isCoverCore>[0] & { poi: boolean }
) =>
  image.ingestion === ImageIngestionStatus.Scanned &&
  isCoverCore(image, 'minorContent') &&
  !image.poi;

/**
 * An image the list surfaces would not show as a cover is withheld from all but its crucible's
 * owner and moderators.
 */
export const isCrucibleImageWithheld = (
  image: Parameters<typeof isCrucibleCoverListed>[0],
  viewer: { ownerId: number; viewerId?: number; isModerator: boolean }
) => !viewer.isModerator && viewer.ownerId !== viewer.viewerId && !isCrucibleCoverListed(image);

/**
 * Which crucibles the semantic search index keeps: the scans every list surface requires, a cover
 * that is not minor, acceptable-minor, POI or blocked, not Cancelled, not taken down, and an owner
 * who is not banned or deleted. The event-engine's CRUCIBLE_ELIGIBLE_SQL is a copy, pinned by the
 * crucible-eligibility parity test. The viewer's levels, textNsfw and the green-site gate are
 * applied per query.
 */
export const crucibleSemanticEligibleWhere: Prisma.Sql[] = [
  crucibleScannedSql,
  Prisma.sql`NOT i.minor AND NOT i."acceptableMinor" AND NOT i.poi AND NOT ${hasBlockMarkerSql(
    'i'
  )}`,
  Prisma.sql`c.status <> ${CrucibleStatus.Cancelled}::"CrucibleStatus"`,
  Prisma.sql`c."takenDownAt" IS NULL`,
  Prisma.sql`NOT EXISTS (SELECT 1 FROM "User" u WHERE u.id = c."userId"
    AND (u."bannedAt" IS NOT NULL OR u."deletedAt" IS NOT NULL))`,
];

/** The cover fields isCrucibleHiddenByScan reads: select them wherever it is called. */
export const crucibleCoverScanSelect = {
  ingestion: true,
  nsfwLevel: true,
  needsReview: true,
  tosViolation: true,
} satisfies Prisma.ImageSelect;

/** Every level value (1-63) sharing a bit with `level`: a bitmask test as a Prisma `in` filter. */
export const levelsIntersecting = (level: number) =>
  Array.from({ length: 63 }, (_, i) => i + 1).filter((mask) => (mask & level) !== 0);
