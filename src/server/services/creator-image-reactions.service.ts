import { Prisma } from '@prisma/client';
import { OWNER_MEDIA_EXEMPT_BLOCKS } from '@civitai/shared/owner-media';
import { dbWrite } from '~/server/db/client';
import { IMAGE_REACTOR_TYPES } from '~/server/services/image-reactors.service';
import { getMetricExcludedUserIds } from '~/server/services/metric-excluded-users.service';
import { imageReactionListedToViewer } from '~/server/services/reaction-privacy.service';

const IMAGE_WINDOW = 25;
type ReactionType = (typeof IMAGE_REACTOR_TYPES)[number];
export type CreatorReactionCursor = {
  imageId: number;
  after?: { userId: number; reaction: ReactionType };
};
type ReactionRow = {
  imageId: number;
  userId: number;
  username: string;
  reaction: ReactionType;
  reactedAt: Date;
};

export async function getCreatorImageReactions(
  creatorId: number,
  limit: number,
  cursor?: CreatorReactionCursor
) {
  // primary: honor ownership changes when selecting the next image window.
  const images = await dbWrite.image.findMany({
    where: { userId: creatorId, type: 'image', id: { gte: cursor?.imageId ?? 1 } },
    orderBy: { id: 'asc' },
    take: IMAGE_WINDOW + 1,
    select: { id: true },
  });
  const imageIds = images.slice(0, IMAGE_WINDOW).map(({ id }) => id);
  if (!imageIds.length) return { items: [], next: null };

  const excluded = await getMetricExcludedUserIds();

  const resume = cursor?.after
    ? Prisma.sql`AND ("ImageReaction"."imageId", "ImageReaction"."userId", reaction) >
        (${cursor.imageId}, ${cursor.after.userId}, ${cursor.after.reaction}::"ReviewReactions")`
    : Prisma.empty;
  const exclude = excluded.length
    ? Prisma.sql`AND NOT ("ImageReaction"."userId" = ANY(${excluded}::int[]))`
    : Prisma.empty;
  const types = IMAGE_REACTOR_TYPES.map((type) => Prisma.sql`${type}::"ReviewReactions"`);

  // Cap candidates contributed by each image before the final sort.
  const rows = await dbWrite.$queryRaw<ReactionRow[]>`
    SELECT i.id AS "imageId", r."userId", r.username, r.reaction, r."reactedAt"
    FROM "Image" i
    CROSS JOIN LATERAL (
      SELECT "ImageReaction"."userId", u.username, reaction, "ImageReaction"."createdAt" AS "reactedAt"
      FROM "ImageReaction"
      JOIN "User" u ON u.id = "ImageReaction"."userId"
      WHERE "ImageReaction"."imageId" = i.id
        AND reaction IN (${Prisma.join(types)})
        AND u.username IS NOT NULL AND u."deletedAt" IS NULL AND u."bannedAt" IS NULL
        AND ${imageReactionListedToViewer(creatorId)}
        ${resume}
        ${exclude}
      ORDER BY "ImageReaction"."userId", reaction
      LIMIT ${limit + 1}
    ) r
    WHERE i.id IN (${Prisma.join(imageIds)}) AND i."userId" = ${creatorId} AND i.type = 'image'
      AND (i.ingestion IS DISTINCT FROM 'Blocked'
        OR i."blockedFor" IN (${Prisma.join([...OWNER_MEDIA_EXEMPT_BLOCKS])}))
    ORDER BY i.id, r."userId", r.reaction
    LIMIT ${limit + 1}
  `;

  const items = rows.slice(0, limit);
  const last = items.at(-1);
  const nextImage = images[IMAGE_WINDOW];
  const next: CreatorReactionCursor | null =
    rows.length > limit && last
      ? { imageId: last.imageId, after: { userId: last.userId, reaction: last.reaction } }
      : nextImage
      ? { imageId: nextImage.id }
      : null;
  return { items, next };
}
