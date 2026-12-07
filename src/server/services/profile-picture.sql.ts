import { Prisma } from '@prisma/client';
import {
  hasBlockMarkerSql,
  imageNotRestrictedSql,
  imageReviewedSql,
  notHeldForReviewSql,
} from '~/server/common/image-visibility';
import type { PictureViewer } from '@civitai/db-queries/profile-picture-clear';
import type { ProfileImage } from '~/server/selectors/image.selector';
import { imageForViewer } from '~/shared/utils/image-blocked';

/**
 * When a profile picture may be served to `viewer` (`PictureViewer`); any other picture is served as
 * none. Its owner still sees it under a hold other than the owner-hidden ones; anyone else sees no
 * held picture. `servablePictureTextFor` is its twin for the other apps: change both together.
 */
export const servableProfilePictureSqlFor = (viewer: PictureViewer) => Prisma.sql`
  i.ingestion <> 'Blocked'::"ImageIngestionStatus"
  AND i."nsfwLevel" != 0
  AND ${viewer === 'owner' ? notHeldForReviewSql() : Prisma.sql`i."needsReview" IS NULL`}
  AND ${imageReviewedSql('i')}
  AND ${imageNotRestrictedSql()}
  AND NOT ${hasBlockMarkerSql('i')}
`;

/** `servableProfilePictureSqlFor('other')`: the rule for a read shown to anyone but the owner. */
export const servableProfilePictureSql = servableProfilePictureSqlFor('other');

export {
  fallbackUserImageColumn,
  fallbackUserImageColumnOf,
  userImageNamesHeldPicture,
  userImageNamesHeldPictureOf,
} from '~/server/services/profile-picture-fallback.sql';

export type RawQueryClient = {
  $queryRaw<T = unknown>(
    query: TemplateStringsArray,
    ...values: unknown[]
  ): Prisma.PrismaPromise<T>;
};

// `profileImageSelect`'s columns, over `Image` aliased `i`.
const profilePictureColumnsSql = Prisma.sql`i.id, i.name, i.url, i."nsfwLevel", i.hash, i."userId",
  i.ingestion, i.type, i.width, i.height, i.metadata`;

/** The profile pictures among `imageIds` that may be served; the rest are left out. */
export async function getServableProfilePictures(db: RawQueryClient, imageIds: number[]) {
  if (!imageIds.length) return [];
  const pictures = await db.$queryRaw<ProfileImage[]>`
    SELECT ${profilePictureColumnsSql}
    FROM "Image" i
    WHERE i.id IN (${Prisma.join(imageIds)}) AND ${servableProfilePictureSql}
  `;
  return pictures.map((picture) => imageForViewer(picture, false));
}

/**
 * A user's own profile picture whatever its scan state, except one under an owner-hidden review hold
 * (`notHeldForReviewSql`), for the reads
 * that serve it to its owner or a moderator. Raw SQL: the Prisma find queries null an unscanned
 * picture for every viewer.
 */
export async function getProfilePictureOfUser(db: RawQueryClient, userId: number) {
  const [picture] = await db.$queryRaw<ProfileImage[]>`
    SELECT ${profilePictureColumnsSql}
    FROM "User" u
    JOIN "Image" i ON i.id = u."profilePictureId"
    WHERE u.id = ${userId} AND ${notHeldForReviewSql()}
  `;
  return picture ? imageForViewer(picture, false) : null;
}
