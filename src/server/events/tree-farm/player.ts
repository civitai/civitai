import { Prisma } from '@prisma/client';
import { eventInGoodStandingSql, eventPlayerEligibleSql } from '~/server/events/player-eligibility';
import {
  TREE_FARM_2026_NEW_ACCOUNTS_ALLOWED,
  TREE_FARM_2026_STARTS_AT,
} from '~/shared/constants/treefarm2026.constants';

/**
 * Who may play the Tree Farm, against the user row aliased `u`: in good standing and not muted;
 * with TREE_FARM_2026_NEW_ACCOUNTS_ALLOWED off, also older than the event or above the score tier.
 */
export const treeFarmPlayerSql = (u: Prisma.Sql = Prisma.raw('u')) =>
  Prisma.sql`((${
    TREE_FARM_2026_NEW_ACCOUNTS_ALLOWED
      ? eventInGoodStandingSql(u)
      : eventPlayerEligibleSql(TREE_FARM_2026_STARTS_AT, u)
  }) AND ${u}.muted IS NOT TRUE)`;
