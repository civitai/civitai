import { Prisma } from '@prisma/client';
import {
  eventAccountOldEnoughSql,
  eventInGoodStandingSql,
} from '~/server/events/player-eligibility';
import {
  TREE_FARM_2026_NEW_ACCOUNTS_ALLOWED,
  TREE_FARM_2026_STARTS_AT,
} from '~/shared/constants/treefarm2026.constants';
import { UserFlag } from '~/shared/constants/user-flags.constants';

/**
 * Who may take part, against the user row aliased `u`: not muted, and not banned, deleted or
 * memorialized (a memorial sets no ban, and Civchan would keep hanging for them). A participation
 * ban or the event-points flag does not stop it: Justin's call (hq:tree_farm_accounts_3hy8), they
 * only keep an account off the leaderboard (treeFarmCreditSql). No bind parameters but the flag, so
 * the milestone availableQuery can inline it.
 */
export const treeFarmParticipantSql = (u: Prisma.Sql = Prisma.raw('u')) =>
  Prisma.sql`COALESCE((${u}."bannedAt" IS NULL AND ${u}."deletedAt" IS NULL
    AND ${u}.muted IS NOT TRUE AND (${u}.flags & ${UserFlag.Memorialized}::int) = 0), false)`;

/**
 * Who may hang ornaments, plant or join trees and claim the starter: a participant; with
 * TREE_FARM_2026_NEW_ACCOUNTS_ALLOWED off, also older than the event or above the score tier.
 */
export const treeFarmHangerSql = (u: Prisma.Sql = Prisma.raw('u')) =>
  TREE_FARM_2026_NEW_ACCOUNTS_ALLOWED
    ? treeFarmParticipantSql(u)
    : Prisma.sql`(${treeFarmParticipantSql(u)} AND COALESCE(${eventAccountOldEnoughSql(
        TREE_FARM_2026_STARTS_AT,
        u
      )}, false))`;

/**
 * Who has a leaderboard row and counts on the roster: a hanger in good standing for event points,
 * so neither participation-banned nor excluded from event points. Their ornaments still fill and
 * ship trees.
 */
export const treeFarmCreditSql = (u: Prisma.Sql = Prisma.raw('u')) =>
  Prisma.sql`(${treeFarmHangerSql(u)} AND ${eventInGoodStandingSql(u)})`;
