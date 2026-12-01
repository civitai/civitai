import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import {
  hungTodaySql,
  ornamentOnImageSql,
  ornamentPlacementData,
} from '~/server/events/tree-farm/ornament-row';
import { TREE_CAPACITY } from '~/shared/constants/treefarm2026.constants';

// Rules: once a day per ornament, 20 per tree (docs/features/holiday-tree-farm.md,
// civitai/civitai#11055). This runs the SQL that decides placeOrnament's refusals on a real
// Postgres, with rows from placeOrnament's own builder; the comparison and locked transaction around
// it get their own test before the line is switched on.

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

let h: Awaited<ReturnType<typeof startPglitePrisma>>;
const PLACER = 8001;
const ORNAMENT = 31;
const OTHER_ORNAMENT = 32;
const TREE_IMAGE = 500;
const pose = { x: 0.5, y: 0.5, scale: 0.2, rotation: 0 };

async function hang(o: {
  placer: number;
  cosmeticId: number;
  imageId: number;
  status?: string;
  daysAgo?: number;
}) {
  const data = ornamentPlacementData({ cosmeticId: o.cosmeticId, pose, treeId: 1 });
  await h.prisma.$executeRaw`
    INSERT INTO "Placement" (surface, "targetType", "targetId", "placerId", free, status, data, "createdAt")
    VALUES ('sticker', 'image', ${o.imageId}, ${o.placer}, true, ${o.status ?? 'approved'},
      ${JSON.stringify(data)}::jsonb, now() - ${o.daysAgo ?? 0}::int * interval '1 day')
  `;
}

const hungToday = async (placer: number, cosmeticId: number) => {
  const [row] = await h.prisma.$queryRaw<{ hung: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM "Placement" p WHERE ${hungTodaySql(
        Prisma.sql`${placer}`,
        Prisma.sql`${cosmeticId}`
      )}
    ) AS hung
  `;
  return row.hung;
};

const ornamentsOn = async (imageId: number) => {
  const [row] = await h.prisma.$queryRaw<{ n: number }[]>`
    SELECT COUNT(*)::int AS n FROM "Placement" p WHERE ${ornamentOnImageSql(Prisma.sql`${imageId}`)}
  `;
  return row.n;
};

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
  `);
});

afterAll(async () => {
  await h?.stop();
});

describe('once a day per ornament', () => {
  it('a second hang of the same ornament today is refused; another ornament is not', async () => {
    expect(await hungToday(PLACER, ORNAMENT)).toBe(false);
    await hang({ placer: PLACER, cosmeticId: ORNAMENT, imageId: 1 });
    expect(await hungToday(PLACER, ORNAMENT)).toBe(true);
    expect(await hungToday(PLACER, OTHER_ORNAMENT)).toBe(false);
  });

  it('a taken-down ornament still used its day', async () => {
    await hang({ placer: PLACER + 1, cosmeticId: ORNAMENT, imageId: 2, status: 'removed' });
    expect(await hungToday(PLACER + 1, ORNAMENT)).toBe(true);
  });

  it("yesterday's hang does not count today", async () => {
    await hang({ placer: PLACER + 2, cosmeticId: ORNAMENT, imageId: 3, daysAgo: 1 });
    expect(await hungToday(PLACER + 2, ORNAMENT)).toBe(false);
  });
});

describe('20 per tree', () => {
  it('counts approved ornaments only, so the 21st is refused and a takedown frees a slot', async () => {
    for (let i = 0; i < TREE_CAPACITY; i++)
      await hang({ placer: 9000 + i, cosmeticId: ORNAMENT, imageId: TREE_IMAGE });
    // placeOrnament refuses when this count is >= TREE_CAPACITY.
    expect(await ornamentsOn(TREE_IMAGE)).toBe(TREE_CAPACITY);

    await h.prisma.$executeRaw`
      UPDATE "Placement" SET status = 'removed'
      WHERE id = (SELECT MIN(id) FROM "Placement" WHERE "targetId" = ${TREE_IMAGE})
    `;
    expect(await ornamentsOn(TREE_IMAGE)).toBe(TREE_CAPACITY - 1);
  });
});
