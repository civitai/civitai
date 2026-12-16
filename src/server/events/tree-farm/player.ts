import { Prisma } from '@prisma/client';
import {
  eventAccountActiveSql,
  eventAccountOldEnoughSql,
} from '~/server/events/player-eligibility';
import {
  TREE_FARM_2026_NEW_ACCOUNTS_ALLOWED,
  TREE_FARM_2026_STARTS_AT,
} from '~/shared/constants/treefarm2026.constants';
import { UserFlag } from '~/shared/constants/user-flags.constants';

/**
 * Who may hang ornaments, plant or join trees and claim the starter, against the user row aliased
 * `u`: not banned, deleted, participation-banned, muted or memorialized (a memorial sets the points
 * flag but no ban, and Civchan would keep hanging for them); with TREE_FARM_2026_NEW_ACCOUNTS_ALLOWED
 * off, also older than the event or above the score tier. An account excluded from event points
 * still hangs, and its ornaments fill and ship trees; it gets no credit (treeFarmCreditSql).
 */
export const treeFarmHangerSql = (u: Prisma.Sql = Prisma.raw('u')) =>
  Prisma.sql`COALESCE((${eventAccountActiveSql(u)} AND ${u}.muted IS NOT TRUE
    AND (${u}.flags & ${UserFlag.Memorialized}::int) = 0${
    TREE_FARM_2026_NEW_ACCOUNTS_ALLOWED
      ? Prisma.empty
      : Prisma.sql` AND ${eventAccountOldEnoughSql(TREE_FARM_2026_STARTS_AT, u)}`
  }), false)`;

/**
 * Who earns Tree Farm credit (leaderboard rows, roster counts): a hanger not excluded from event
 * points.
 */
export const treeFarmCreditSql = (u: Prisma.Sql = Prisma.raw('u')) =>
  Prisma.sql`(${treeFarmHangerSql(u)} AND (${u}.flags & ${
    UserFlag.ExcludeFromEventPoints
  }::int) = 0)`;
