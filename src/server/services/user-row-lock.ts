import type { Prisma } from '@prisma/client';

/**
 * Holds an account's row until the transaction ends. A writer that writes `User.meta` back whole
 * reads it after this, so a key another writer set since (a participation ban) is kept, not
 * overwritten. `setParticipationBan` takes the same lock. NO KEY UPDATE does not block inserts that
 * reference the user.
 */
export async function lockUserRow(tx: Pick<Prisma.TransactionClient, '$queryRaw'>, userId: number) {
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR NO KEY UPDATE`;
}
