import type { Prisma } from '@prisma/client';

// Apart from creator-mystery-pack.service: the box payout checks the seller here, and the pack
// service reaches the payout through the box service (docs/dev/import-cycles.md).

type Tx = Prisma.TransactionClient;

/** Reads the primary, not the session: a mute or ban the session hasn't seen must still count. */
export async function creatorIsRestricted(client: Tx, userId: number) {
  const [user] = await client.$queryRaw<
    { muted: boolean; bannedAt: Date | null; deletedAt: Date | null }[]
  >`SELECT muted, "bannedAt", "deletedAt" FROM "User" WHERE id = ${userId}`;
  return !user || user.muted || !!user.bannedAt || !!user.deletedAt;
}
