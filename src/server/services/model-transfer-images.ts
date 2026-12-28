import { imageHeld } from '@civitai/db-queries/content-deletion';
import { Prisma } from '@prisma/client';
import { dbWrite } from '~/server/db/client';
import { toPrismaSql } from '~/server/db/prisma-sql-kysely';
import {
  descriptionImagesMovingWith,
  movesWithModelsSql,
} from '~/server/services/model-description-images.service';

type TransferImages = { modelIds: number[]; postIds: number[]; sourceUserIds: number[] };

/**
 * The `"Image"` rows a model transfer moves to the new owner: the previous owners' images in the
 * moved posts and the description rows that go with the models (`descriptionImagesMovingWith`).
 * A held row (`imageHeld`) stays with the owner it was held under.
 */
export async function imagesMovingWith({ modelIds, postIds, sourceUserIds }: TransferImages) {
  const postImages = postIds.length
    ? await dbWrite.$queryRaw<{ id: number }[]>`
        SELECT id FROM "Image"
        WHERE "postId" = ANY(${postIds}::int[])
          AND "userId" = ANY(${sourceUserIds}::int[])
          AND NOT ${toPrismaSql(imageHeld())}
      `
    : [];
  return [...postImages.map((i) => i.id), ...(await descriptionImagesMovingWith(modelIds))];
}

/**
 * `imagesMovingWith`'s rule, for the owner write to check again against the unaliased `"Image"`:
 * the ids are read before the transaction, so a hold or owner change since keeps the row (and, for
 * a description row, a new use).
 */
export const imagesMovingWithSql = ({ modelIds, postIds, sourceUserIds }: TransferImages) =>
  Prisma.sql`"Image"."userId" = ANY(${sourceUserIds}::int[])
    AND NOT ${toPrismaSql(imageHeld())}
    AND ("Image"."postId" = ANY(${postIds}::int[]) OR ${movesWithModelsSql(modelIds)})`;
