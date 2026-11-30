import { Prisma } from '@prisma/client';
import { eventInGoodStandingSql, eventPlayerEligibleSql } from '~/server/events/player-eligibility';
import {
  TREE_FARM_2026_NEW_ACCOUNTS_ALLOWED,
  TREE_FARM_2026_STARTS_AT,
} from '~/shared/constants/treefarm2026.constants';

/**
 * Who may play the Tree Farm, against the user row aliased `u`: one predicate for hanging
 * ornaments, the starter claim, the boards and the milestone claims, so they cannot disagree.
 * Good standing (not banned, deleted, excluded from events or participation-banned) and not muted;
 * with TREE_FARM_2026_NEW_ACCOUNTS_ALLOWED off, also older than the event or above the score tier.
 * Its only bound values are integers and code constants.
 */
export const treeFarmPlayerSql = (u: Prisma.Sql = Prisma.raw('u')) =>
  Prisma.sql`((${
    TREE_FARM_2026_NEW_ACCOUNTS_ALLOWED
      ? eventInGoodStandingSql(u)
      : eventPlayerEligibleSql(TREE_FARM_2026_STARTS_AT, u)
  }) AND ${u}.muted IS NOT TRUE)`;
