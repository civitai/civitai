import { Prisma } from '@prisma/client';
import { dbRead } from '~/server/db/client';
import type { ProfileImage } from '~/server/selectors/image.selector';
import { getBasicDataForUsers, getProfilePicturesForUsers } from '~/server/services/user.service';
import { getMetricExcludedUserIds } from '~/server/services/metric-excluded-users.service';
import { isOwnerExemptBlock } from '~/shared/utils/image-blocked';
import { imageReactionListedToViewer } from '~/server/services/reaction-privacy.service';
import { throwNotFoundError } from '~/server/utils/errorHandling';
import { getIsSafeBrowsingLevel } from '~/shared/constants/browsingLevel.constants';
import type { ReviewReactions } from '~/shared/utils/prisma/enums';

// Dislike is retired from the UI, same exclusion as Creator Studio's "Who reacted".
export const IMAGE_REACTOR_TYPES = ['Like', 'Heart', 'Laugh', 'Cry'] as const;
export const IMAGE_REACTORS_LIMIT = 10;

type ReactorRow = { userId: number; reaction: ReviewReactions };

/**
 * Groups rows (already in newest-account order) into at most `limit` distinct users. A user has at most one row
 * per reaction type, so fetching `limit * IMAGE_REACTOR_TYPES.length` rows always completes the last user kept.
 */
export function groupReactorRows(rows: ReactorRow[], limit = IMAGE_REACTORS_LIMIT) {
  const byUser = new Map<number, ReviewReactions[]>();
  for (const { userId, reaction } of rows) {
    const reactions = byUser.get(userId);
    if (reactions) reactions.push(reaction);
    else if (byUser.size < limit) byUser.set(userId, [reaction]);
  }
  return [...byUser].map(([userId, reactions]) => ({ userId, reactions }));
}

// Same rule as Creator Studio's "Who reacted": only a scanned, safe-level picture leaves the server.
export function safeProfilePicture(picture: ProfileImage | null | undefined) {
  return picture?.ingestion === 'Scanned' && getIsSafeBrowsingLevel(picture.nsfwLevel)
    ? picture
    : null;
}

// An owner-exempt block (AiNotVerified) is not a removal: the owner fixes it by adding metadata, so they keep the list.
// Creator Studio's `imageAudienceListable` / `ownsListableContent` apply the same rule.
export function hidesReactors(image: { ingestion: string; blockedFor: string | null }) {
  return image.ingestion === 'Blocked' && !isOwnerExemptBlock(image.blockedFor);
}

/**
 * The newest accounts that reacted to one of the caller's images. Not reaction-time order: only the
 * `(imageId, userId) INCLUDE (reaction)` index serves this at constant cost; no index covers `createdAt` with
 * `userId`, so ordering by it reads every reaction on the image.
 */
export async function getImageReactors({ imageId, userId }: { imageId: number; userId: number }) {
  const image = await dbRead.image.findUnique({
    where: { id: imageId },
    select: { userId: true, ingestion: true, blockedFor: true },
  });
  if (!image || image.userId !== userId || hidesReactors(image))
    throw throwNotFoundError(`No image with id ${imageId}`);

  // Reactors not counted in the reaction totals are left out so the list and the counts agree. Filtered in SQL
  // rather than after, so the LIMIT still fills a page. Empty when unavailable: everyone is listed.
  const notCounted = await getMetricExcludedUserIds();
  const rows = await dbRead.$queryRaw<ReactorRow[]>`
    SELECT "userId", reaction FROM "ImageReaction"
    WHERE "imageId" = ${imageId}
      AND reaction::text IN (${Prisma.join([...IMAGE_REACTOR_TYPES])})
      AND ${imageReactionListedToViewer(userId)}
      ${
        notCounted.length
          ? Prisma.sql`AND NOT ("userId" = ANY(${notCounted}::int[]))`
          : Prisma.empty
      }
    ORDER BY "userId" DESC
    LIMIT ${IMAGE_REACTORS_LIMIT * IMAGE_REACTOR_TYPES.length}
  `;
  const grouped = groupReactorRows(rows);
  if (!grouped.length) return [];

  const ids = grouped.map((r) => r.userId);
  const [users, profilePictures] = await Promise.all([
    getBasicDataForUsers(ids),
    getProfilePicturesForUsers(ids),
  ]);

  return grouped.map(({ userId, reactions }) => {
    const user = users[userId];
    const deleted = !user || !!user.deletedAt;
    return {
      userId,
      reactions,
      username: deleted ? null : user.username,
      deletedAt: user?.deletedAt ?? null,
      profilePicture: deleted ? null : safeProfilePicture(profilePictures[userId]),
    };
  });
}
