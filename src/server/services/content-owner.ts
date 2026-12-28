import { Prisma } from '@prisma/client';

/**
 * Moves posts and their images to a new owner: the two writes a model transfer and a Tree Farm
 * private tree ship share. Returned unawaited so a caller can put them in its own batch or
 * transaction; the caller owns everything an owner change touches beyond these rows.
 */
export const moveOwnerStatements = (
  db: Pick<Prisma.TransactionClient, '$executeRaw'>,
  {
    postIds,
    imageIds,
    userId,
    imagesWhere = Prisma.sql`true`,
  }: {
    postIds: number[];
    imageIds: number[];
    userId: number;
    /** Checked again in the write, against the unaliased `"Image"`: an image it rejects stays. */
    imagesWhere?: Prisma.Sql;
  }
) => [
  db.$executeRaw`UPDATE "Post" SET "userId" = ${userId} WHERE id = ANY(${postIds}::int[])`,
  db.$executeRaw`UPDATE "Image" SET "userId" = ${userId}
    WHERE id = ANY(${imageIds}::int[]) AND (${imagesWhere})`,
];
