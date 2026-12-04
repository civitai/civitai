import type { Prisma } from '@prisma/client';

type RawClient = Pick<Prisma.TransactionClient, '$queryRawUnsafe'>;

/**
 * Holds an account's row until the transaction ends. A writer that writes `User.meta` back whole
 * reads it after this, so a key another writer set since is kept, not overwritten. A transaction
 * that also locks the account's `UserStrike` rows takes this first, so the two orders cannot
 * deadlock. NO KEY UPDATE does not block inserts that reference the user; take it before an insert
 * whose foreign key would take KEY SHARE on this row, or two such transactions deadlock.
 */
export async function lockUserRow(tx: RawClient, userId: number) {
  await tx.$queryRawUnsafe(`SELECT id FROM "User" WHERE id = $1 FOR NO KEY UPDATE`, userId);
}
