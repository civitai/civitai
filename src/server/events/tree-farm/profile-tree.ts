import { Prisma } from '@prisma/client';
import { participationBannedSql } from '~/server/services/participation-ban';
import { TREE_FARM_2026_EVENT } from '~/shared/constants/treefarm2026.constants';

/**
 * The tree a player's profile shows: their one personal tree still open or full
 * (EventTree_sponsor_active_key allows one), which a hang can only reach while it is open.
 */
export const profileTreeIdSql = (ownerId: number) => Prisma.sql`
  SELECT t.id FROM "EventTree" t
  WHERE t."sponsorId" = ${ownerId} AND t.event = ${TREE_FARM_2026_EVENT} AND t.kind = 'private'
    AND t.status IN ('private_open', 'private_full')
`;

/**
 * The owner turned the section on, and is not banned, participation-banned or deleted. Shared by
 * the profile read and the hang gate, so they agree on when a profile shows a tree.
 */
export const profileTreeOnSql = (ownerId: number) => Prisma.sql`
  EXISTS (
    SELECT 1 FROM "UserProfile" up JOIN "User" u ON u.id = up."userId"
    WHERE up."userId" = ${ownerId} AND u."bannedAt" IS NULL AND u."deletedAt" IS NULL
      AND NOT ${participationBannedSql()}
      AND up."profileSectionsSettings" @> '[{"key": "holiday", "enabled": true}]'::jsonb
  )
`;
