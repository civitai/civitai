import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import {
  hungTodaySql,
  ornamentOnImageSql,
  ornamentPlacementData,
  ornamentRefusal,
} from '~/server/events/tree-farm/ornament-row';
import { TREE_CAPACITY } from '~/shared/constants/treefarm2026.constants';

// Rules: once a day per ornament, 20 per tree (docs/features/holiday-tree-farm.md,
// civitai/civitai#11055). The SQL that placeOrnament reads under its locks runs on a real Postgres,
// with rows from placeOrnament's own builder, and feeds ornamentRefusal, the rule placeOrnament
// throws on. Two placers racing for the last slot is the concurrency test that gates the line.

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
  removedBy?: string;
  daysAgo?: number;
}) {
  const data = ornamentPlacementData({ cosmeticId: o.cosmeticId, pose, treeId: 1 });
  await h.prisma.$executeRaw`
    INSERT INTO "Placement" (surface, "targetType", "targetId", "placerId", free, status, "removedBy", data, "createdAt")
    VALUES ('sticker', 'image', ${o.imageId}, ${o.placer}, true, ${o.status ?? 'approved'}, ${
    o.removedBy ?? null
  },
      ${JSON.stringify(data)}::jsonb, now() - ${o.daysAgo ?? 0}::int * interval '1 day')
  `;
}

// Hangs are written at now(), so the event start is moved instead of the clock.
const LAUNCHED = new Date(Date.now() - 60 * 60 * 1000);
const IN_PREVIEW = new Date(Date.now() + 60 * 60 * 1000);

const hungToday = async (placer: number, cosmeticId: number, startsAt = LAUNCHED) => {
  const [row] = await h.prisma.$queryRaw<{ hung: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM "Placement" p WHERE ${hungTodaySql(
        Prisma.sql`${placer}`,
        Prisma.sql`${cosmeticId}`,
        startsAt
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
      "removedBy" TEXT,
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
    expect(ornamentRefusal({ ornaments: 1, hungToday: await hungToday(PLACER, ORNAMENT) })).toBe(
      "You've already hung that ornament today"
    );
    expect(
      ornamentRefusal({ ornaments: 1, hungToday: await hungToday(PLACER, OTHER_ORNAMENT) })
    ).toBeNull();
  });

  it('a taken-down ornament still used its day', async () => {
    await hang({ placer: PLACER + 1, cosmeticId: ORNAMENT, imageId: 2, status: 'removed' });
    expect(await hungToday(PLACER + 1, ORNAMENT)).toBe(true);
  });

  // The preview reset takes every preview ornament off, as the tree's owner, hours before launch on
  // the same UTC day. If that counted, a tester could not hang the ornament again on launch day.
  it('a preview hang the reset took off does not use the day; a moderator takedown still does', async () => {
    await hang({
      placer: PLACER + 3,
      cosmeticId: ORNAMENT,
      imageId: 4,
      status: 'removed',
      removedBy: 'owner',
    });
    expect(await hungToday(PLACER + 3, ORNAMENT, IN_PREVIEW)).toBe(false);
    // After launch the same takedown keeps the day: the reset only ever runs before it.
    expect(await hungToday(PLACER + 3, ORNAMENT, LAUNCHED)).toBe(true);
    await hang({
      placer: PLACER + 4,
      cosmeticId: ORNAMENT,
      imageId: 5,
      status: 'removed',
      removedBy: 'moderator',
    });
    expect(await hungToday(PLACER + 4, ORNAMENT, IN_PREVIEW)).toBe(true);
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
    expect(await ornamentsOn(TREE_IMAGE)).toBe(TREE_CAPACITY);
    expect(ornamentRefusal({ ornaments: await ornamentsOn(TREE_IMAGE), hungToday: false })).toBe(
      'This tree is full'
    );

    await h.prisma.$executeRaw`
      UPDATE "Placement" SET status = 'removed'
      WHERE id = (SELECT MIN(id) FROM "Placement" WHERE "targetId" = ${TREE_IMAGE})
    `;
    expect(await ornamentsOn(TREE_IMAGE)).toBe(TREE_CAPACITY - 1);
    expect(
      ornamentRefusal({ ornaments: await ornamentsOn(TREE_IMAGE), hungToday: false })
    ).toBeNull();
  });
});
