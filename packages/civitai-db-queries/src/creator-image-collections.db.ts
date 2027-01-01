import type { DB } from '@civitai/db-schema/kysely';
import { sql, type Expression, type Kysely } from 'kysely';

const IMAGE_WINDOW = 100;

export type CreatorImageCollectionCursor = { imageId: number; collectionId?: number };
type Membership = {
  imageId: number;
  collectionId: number;
  collectionName: string;
  username: string | null;
};

export async function readCreatorImageCollections(
  db: Kysely<DB>,
  {
    creatorId,
    browsingLevel,
    limit,
    cursor,
    collectionVisible,
    imageVisible,
    excludedOwners,
  }: {
    creatorId: number;
    browsingLevel: number;
    limit: number;
    cursor?: CreatorImageCollectionCursor;
    collectionVisible: Expression<boolean>;
    imageVisible: Expression<boolean>;
    excludedOwners: number[];
  }
) {
  const images = await db
    .selectFrom('Image')
    .select('id')
    .where('userId', '=', creatorId)
    .where('type', '=', 'image')
    .where('id', '>=', cursor?.imageId ?? 1)
    .orderBy('id')
    .limit(IMAGE_WINDOW + 1)
    .execute();

  const imageIds = images.slice(0, IMAGE_WINDOW).map(({ id }) => id);
  if (!imageIds.length) return { items: [], next: null };

  const resume =
    cursor?.collectionId === undefined
      ? sql`TRUE`
      : sql`(i.id, c.id) > (${cursor.imageId}, ${cursor.collectionId})`;

  // Each image contributes at most one page of distinct memberships to the final sort.
  const { rows } = await sql<Membership>`
    SELECT i.id AS "imageId", memberships.*
    FROM "Image" i
    LEFT JOIN "Post" p ON p.id = i."postId"
    CROSS JOIN LATERAL (
      SELECT DISTINCT c.id AS "collectionId", c.name AS "collectionName", u.username
      FROM "CollectionItem" ci
      JOIN "Collection" c ON c.id = ci."collectionId"
      JOIN "User" u ON u.id = c."userId"
      WHERE ci."imageId" = i.id AND ci.status = 'ACCEPTED'
        AND ${resume}
        AND ${collectionVisible}
        AND (c."nsfwLevel" & ~${browsingLevel}::int) = 0
        AND NOT (c."userId" = ANY(${excludedOwners}::int[]))
      ORDER BY "collectionId"
      LIMIT ${limit + 1}
    ) memberships
    WHERE i.id = ANY(${imageIds}::int[]) AND i."userId" = ${creatorId} AND i.type = 'image'
      AND i."tosViolation" IS NOT TRUE
      AND i."nsfwLevel" <> 0 AND (i."nsfwLevel" & ~${browsingLevel}::int) = 0
      AND ${imageVisible}
    ORDER BY i.id, memberships."collectionId"
    LIMIT ${limit + 1}
  `.execute(db);

  const items = rows.slice(0, limit);
  const last = items.at(-1);
  const nextImage = images[IMAGE_WINDOW];
  const next: CreatorImageCollectionCursor | null =
    rows.length > limit && last
      ? { imageId: last.imageId, collectionId: last.collectionId }
      : nextImage
      ? { imageId: nextImage.id }
      : null;

  return {
    items: items.map(({ imageId, collectionId, collectionName, username }) => ({
      imageId,
      collection: { id: collectionId, name: collectionName, username },
    })),
    next,
  };
}
