import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import {
  ORNAMENT_RECHARGE_MS,
  ornamentPlacementData,
} from '~/server/events/tree-farm/ornament-row';
import {
  countFreeTier,
  EVENT_WAIVER,
  freePlacementsTodayWhere,
  TEAM_WAIVER,
  teamWaivedWhere,
} from '~/server/services/placement-count-predicates';

// Rule: Tree Farm ornaments never spend the free sticker allowance or the team remix waiver
// (docs/features/holiday-tree-farm.md, civitai/civitai#11055).
vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

let h: Awaited<ReturnType<typeof startPglitePrisma>>;
const PLACER = 7001;

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TABLE "Placement" (
      id SERIAL PRIMARY KEY,
      surface TEXT NOT NULL,
      "targetType" TEXT NOT NULL,
      "targetId" INT NOT NULL,
      "placerId" INT NOT NULL,
      free BOOLEAN NOT NULL,
      status TEXT NOT NULL,
      data JSONB NOT NULL DEFAULT '{}',
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now()
    );
    -- Today, one each: an ordinary free sticker, a team-waived remix, and two Tree Farm ornaments.
    INSERT INTO "Placement" (surface, "targetType", "targetId", "placerId", free, status, data) VALUES
      ('sticker', 'image', 1, ${PLACER}, true, 'approved', '{}'),
      ('remixGallery', 'image', 2, ${PLACER}, true, 'approved', '{"waiver": "${TEAM_WAIVER}"}'),
      ('sticker', 'image', 3, ${PLACER}, true, 'approved', '{"waiver": "${EVENT_WAIVER}"}'),
      ('sticker', 'image', 3, ${PLACER}, true, 'approved', '{"waiver": "${EVENT_WAIVER}"}');
  `);
});

afterAll(async () => {
  await h?.stop();
});

describe('Tree Farm ornaments and the free tier', () => {
  it("do not spend the placer's daily free sticker", async () => {
    const used = await countFreeTier(
      (where) => h.prisma.placement.count({ where }),
      freePlacementsTodayWhere(PLACER)
    );
    // 1 = the ordinary free sticker only. 3 would mean ornaments count against the allowance.
    expect(used).toBe(1);
  });

  it('do not spend the team remix waiver either', async () => {
    // The team waiver's own daily cap counts these rows; ornaments must not be among them.
    const teamUsed = await h.prisma.placement.count({
      where: teamWaivedWhere(freePlacementsTodayWhere(PLACER)),
    });
    expect(teamUsed).toBe(1);
  });
});

describe('the row placeOrnament writes', () => {
  it('carries the marker the free-tier count skips', async () => {
    // Written with the same builder placeOrnament uses, so a writer that drops or renames the
    // waiver fails here: this placer's only row today is an ornament, so the count must be 0.
    const ORNAMENT_PLACER = 7002;
    const data = ornamentPlacementData({
      cosmeticId: 9,
      pose: { x: 0.5, y: 0.5, scale: 0.2, rotation: 0 },
      treeId: 1,
      readyAt: new Date(Date.now() + ORNAMENT_RECHARGE_MS).toISOString(),
    });
    await h.prisma.$executeRaw`
      INSERT INTO "Placement" (surface, "targetType", "targetId", "placerId", free, status, data)
      VALUES ('sticker', 'image', 4, ${ORNAMENT_PLACER}, true, 'approved', ${JSON.stringify(
      data
    )}::jsonb)
    `;
    const used = await countFreeTier(
      (where) => h.prisma.placement.count({ where }),
      freePlacementsTodayWhere(ORNAMENT_PLACER)
    );
    expect(used).toBe(0);
  });
});
