import { Prisma } from '@prisma/client';
import { dbWrite } from '~/server/db/client';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import { logToAxiom } from '~/server/logging/client';
import {
  cosmeticCache,
  refreshOwnedStickerCache,
  refreshUserCosmeticCache,
} from '~/server/redis/caches';
import { revokeCosmeticsFromUsers } from '~/server/services/cosmetic.service';
import {
  TREE_FARM_2026_ENDS_AT,
  TREE_FARM_2026_EVENT,
  TREE_FARM_2026_MILESTONE_KEY,
} from '~/shared/constants/treefarm2026.constants';
import { chunk } from 'lodash-es';
import { retiredOrnamentCosmeticSql, stickerOrnamentSql } from './ornament-row';

/** Uses each copy of an ornament becomes worth when the event ends (Justin: 100 per copy owned). */
export const RETIRED_ORNAMENT_USES = 100;

const HOLDER_BATCH = 1000;

/** The event-only milestone cosmetic every holder loses at the end (prod: the Evergreen Nameplate). */
const eventOnlyMilestoneSql = Prisma.sql`c.source = 'Claim'
  AND c.data ->> ${TREE_FARM_2026_MILESTONE_KEY} = ${TREE_FARM_2026_EVENT}
  AND c.data -> 'eventOnly' = 'true'::jsonb`;

const retiredSticker = Prisma.sql`c.type = 'Sticker'::"CosmeticType" AND ${retiredOrnamentCosmeticSql()}`;

/** What a run would do, read without writing; the end checks want every count at 0. */
export async function readPostEventCounts() {
  const [row] = await dbWrite.$queryRaw<
    {
      liveOrnaments: number;
      liveHoldings: number;
      unfilledRetired: number;
      nameplates: number[];
      nameplateHoldings: number;
    }[]
  >`
    SELECT
      (SELECT count(*) FROM "Cosmetic" c WHERE ${stickerOrnamentSql()})::int AS "liveOrnaments",
      (SELECT count(*) FROM "UserCosmetic" uc JOIN "Cosmetic" c ON c.id = uc."cosmeticId"
        WHERE ${stickerOrnamentSql()})::int AS "liveHoldings",
      (SELECT count(*) FROM "UserCosmetic" uc JOIN "Cosmetic" c ON c.id = uc."cosmeticId"
        WHERE ${retiredSticker} AND uc."remaining" IS NULL)::int AS "unfilledRetired",
      (SELECT coalesce(array_agg(c.id ORDER BY c.id), '{}') FROM "Cosmetic" c
        WHERE ${eventOnlyMilestoneSql}) AS nameplates,
      (SELECT count(*) FROM "UserCosmetic" uc JOIN "Cosmetic" c ON c.id = uc."cosmeticId"
        WHERE ${eventOnlyMilestoneSql})::int AS "nameplateHoldings"
  `;
  return row;
}

/**
 * Turns every live ornament into an ordinary sticker: drops `ornament`, records `ornamentRetired`
 * and `uses`, and sets every holding row of the cosmetics it flips to RETIRED_ORNAMENT_USES, in one
 * transaction. A later run flips nothing and fills only NULL rows of retired ornaments (a late
 * claim or grant), so it never refills spent uses.
 */
export async function retireOrnaments() {
  return dbWrite.$transaction(async (tx) => {
    const flipped = (
      await tx.$queryRaw<{ id: number }[]>`
        UPDATE "Cosmetic" c
        SET data = (c.data - 'ornament')
          || jsonb_build_object('ornamentRetired', true, 'uses', ${RETIRED_ORNAMENT_USES}::int)
        WHERE ${stickerOrnamentSql()}
        RETURNING c.id
      `
    ).map((r) => r.id);
    const holders = await tx.$queryRaw<{ userId: number }[]>`
      WITH set AS (
        UPDATE "UserCosmetic" uc
        SET "remaining" = ${RETIRED_ORNAMENT_USES}::int
        FROM "Cosmetic" c
        WHERE c.id = uc."cosmeticId"
          AND (uc."cosmeticId" = ANY(${flipped}::int[])
            OR (${retiredSticker} AND uc."remaining" IS NULL))
        RETURNING uc."userId"
      )
      SELECT DISTINCT "userId" FROM set
    `;
    return { flipped, holders: holders.map((r) => r.userId) };
  });
}

/** Takes the event-only milestone cosmetic from every holder: unequips, deletes, refreshes caches. */
export async function removeEventOnlyNameplates(
  revoke: typeof revokeCosmeticsFromUsers = revokeCosmeticsFromUsers
) {
  const ids = (
    await dbWrite.$queryRaw<
      { id: number }[]
    >`SELECT c.id FROM "Cosmetic" c WHERE ${eventOnlyMilestoneSql}`
  ).map((r) => r.id);
  if (!ids.length) return { ids, revoked: 0 };
  const holders = (
    await dbWrite.$queryRaw<{ userId: number }[]>`
      SELECT DISTINCT "userId" FROM "UserCosmetic" WHERE "cosmeticId" = ANY(${ids}::int[])
    `
  ).map((r) => r.userId);
  let revoked = 0;
  for (const userIds of chunk(holders, HOLDER_BATCH))
    revoked += (await revoke({ userIds, cosmeticIds: ids })).revoked;
  return { ids, revoked };
}

export type PostEventDeps = {
  isOn: () => Promise<boolean>;
  revoke: typeof revokeCosmeticsFromUsers;
  refreshCaches: (cosmeticIds: number[], userIds: number[]) => Promise<void>;
};

async function refreshCaches(cosmeticIds: number[], userIds: number[]) {
  if (cosmeticIds.length) await cosmeticCache.refresh(cosmeticIds);
  for (const batch of chunk(userIds, HOLDER_BATCH)) {
    await refreshOwnedStickerCache(batch);
    await refreshUserCosmeticCache(batch);
  }
}

export const defaultPostEventDeps: PostEventDeps = {
  // Dark until the Release Captain turns it on, after Justin's yes; off or unreadable reads as off.
  isOn: () => isFlipt(FLIPT_FEATURE_FLAGS.TREE_FARM_2026_POST_EVENT),
  revoke: revokeCosmeticsFromUsers,
  refreshCaches,
};

/**
 * The end-of-event job: ornaments become 100-use stickers and the event-only nameplate leaves every
 * holder. Idempotent; a no-op before ENDS_AT or while the switch is off. Throws when the end check
 * finds anything left, so the job reports the run as failed.
 */
export async function runTreeFarmPostEvent({
  now = new Date(),
  dryRun = false,
  deps = defaultPostEventDeps,
}: { now?: Date; dryRun?: boolean; deps?: PostEventDeps } = {}) {
  if (dryRun) return { dryRun, counts: await readPostEventCounts() };
  if (now < TREE_FARM_2026_ENDS_AT) return { skipped: 'early' as const };
  if (!(await deps.isOn())) return { skipped: 'off' as const };

  const ornaments = await retireOrnaments();
  const nameplates = await removeEventOnlyNameplates(deps.revoke);
  await deps.refreshCaches(ornaments.flipped, ornaments.holders);

  const after = await readPostEventCounts();
  const left = after.liveOrnaments + after.unfilledRetired + after.nameplateHoldings;
  logToAxiom({
    name: 'tree-farm-post-event',
    type: left ? 'error' : 'info',
    payload: {
      flipped: ornaments.flipped,
      filledHolders: ornaments.holders.length,
      nameplates: nameplates.ids,
      revoked: nameplates.revoked,
      after,
    },
  });
  if (left)
    throw new Error(`tree-farm post-event: rows left after the run ${JSON.stringify(after)}`);
  return {
    ornaments: { flipped: ornaments.flipped, holders: ornaments.holders.length },
    nameplates,
    after,
  };
}
