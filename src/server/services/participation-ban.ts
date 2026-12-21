import { Prisma } from '@prisma/client';
import { TRPCError } from '@trpc/server';
import { dbRead, dbWrite } from '~/server/db/client';
import type { UserMeta } from '~/server/schema/user.schema';
import { PARTICIPATION_BANNED_MESSAGE } from '~/shared/constants/participation-ban.constants';

// Leaf module: do not import user.service here (cycle).
export { PARTICIPATION_BANNED_MESSAGE } from '~/shared/constants/participation-ban.constants';

/**
 * The participation ban: no contests, challenges, crucibles, events or leaderboards. Tree Farm is
 * the exception: a banned account still plays there and is kept only off its leaderboard and roster
 * (treeFarmCreditSql in events/tree-farm/player.ts). Stored as
 * `User.meta.contestBanDetails`, the key it had when it covered contests alone. Server-side decisions
 * go through this module, and it is set and lifted only through `setParticipationBan`. The client
 * hook and the moderator app read the same key and must change with it.
 */
export const isParticipationBannedMeta = (meta: unknown) =>
  !!(meta as UserMeta | null | undefined)?.contestBanDetails;

/** For queries over "User"; the alias defaults to `u`. */
export const participationBannedSql = (u: Prisma.Sql = Prisma.raw('u')) =>
  Prisma.sql`${u}.meta ->> 'contestBanDetails' IS NOT NULL`;

/** participationBannedSql as text, for the jobs that build SQL as strings. */
export const participationBannedRawSql = (alias = 'u') =>
  participationBannedSql(Prisma.raw(alias)).text;

/** Sort key for the ban list; an ISO-8601 UTC string, so the text order is chronological. */
export const participationBannedAtSql = Prisma.sql`u."meta" #>> '{contestBanDetails,bannedAt}'`;

const BANNED_AT_FORMAT = '^\\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])T';

/**
 * The UTC day the ban took effect, as a date; NULL when not banned. A ban with an unreadable
 * `bannedAt` counts from 1970-01-01.
 */
export const participationBannedFromSql = (u: Prisma.Sql = Prisma.raw('u')) => {
  const value = Prisma.sql`(${u}.meta #>> '{contestBanDetails,bannedAt}')`;
  return Prisma.sql`(CASE
    WHEN NOT ${participationBannedSql(u)} THEN NULL
    WHEN ${value} ~ ${BANNED_AT_FORMAT}::text
      THEN (substr(${value}, 1, 7) || '-01')::date + (substr(${value}, 9, 2)::int - 1)
    ELSE DATE '1970-01-01'
  END)`;
};

/** For the paths a moderator otherwise skips: the ban beats the moderator exemption. Reads the primary. */
export async function assertNotParticipationBanned(userId: number) {
  if (await isParticipationBanned(userId, dbWrite))
    throw new TRPCError({ code: 'FORBIDDEN', message: PARTICIPATION_BANNED_MESSAGE });
}

export const isParticipationBanned = async (
  userId: number,
  db: Pick<typeof dbRead, 'user'> = dbRead
) => {
  const user = await db.user.findUnique({ where: { id: userId }, select: { meta: true } });
  return isParticipationBannedMeta(user?.meta);
};

async function bannedUserIds(
  userIds: number[],
  db: Pick<typeof dbWrite, 'user'>,
  { siteBanToo }: { siteBanToo: boolean }
): Promise<Set<number>> {
  if (!userIds.length) return new Set();
  const users = await db.user.findMany({
    where: { id: { in: [...new Set(userIds)] } },
    select: { id: true, meta: true, bannedAt: true },
  });
  return new Set(
    users
      .filter((user) => (siteBanToo && user.bannedAt) || isParticipationBannedMeta(user.meta))
      .map((u) => u.id)
  );
}

/** Which of `userIds` are participation-banned. Read from the primary: a ban must hold on the next call. */
export const getParticipationBannedUserIds = (
  userIds: number[],
  db: Pick<typeof dbWrite, 'user'> = dbWrite
) => bannedUserIds(userIds, db, { siteBanToo: false });

/** Which of `userIds` are site-banned (`bannedAt`) or participation-banned. Read from the primary: a ban must hold on the next call. */
export const getSiteOrParticipationBannedUserIds = (
  userIds: number[],
  db: Pick<typeof dbWrite, 'user'> = dbWrite
) => bannedUserIds(userIds, db, { siteBanToo: true });
