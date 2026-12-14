import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import {
  hungTodaySql,
  ornamentOnImageSql,
  ornamentPlacementData,
  ornamentRefusal,
  ORNAMENT_RECHARGE_MS,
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

const HOUR = 60 * 60 * 1000;

/** A hang `ageMs` ago, as placeOrnament writes it; `legacy` leaves out `readyAt`, as hangs before it did. */
async function hang(o: {
  placer: number;
  cosmeticId: number;
  imageId: number;
  status?: string;
  removedBy?: string;
  daysAgo?: number;
  ageMs?: number;
  at?: Date;
  legacy?: boolean;
  readyAt?: Date;
}) {
  const at = o.at ?? new Date(Date.now() - (o.ageMs ?? (o.daysAgo ?? 0) * 24 * HOUR));
  const { readyAt, ...rest } = ornamentPlacementData({
    cosmeticId: o.cosmeticId,
    pose,
    treeId: 1,
    readyAt: (o.readyAt ?? new Date(at.getTime() + ORNAMENT_RECHARGE_MS)).toISOString(),
  });
  const data = o.legacy ? rest : { ...rest, readyAt };
  await h.prisma.$executeRaw`
    INSERT INTO "Placement" (surface, "targetType", "targetId", "placerId", free, status, "removedBy", data, "createdAt")
    VALUES ('sticker', 'image', ${o.imageId}, ${o.placer}, true, ${o.status ?? 'approved'}, ${
    o.removedBy ?? null
  },
      ${JSON.stringify(data)}::jsonb, ${at.toISOString()}::timestamptz AT TIME ZONE 'UTC')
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
      'That ornament is still recharging'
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

// Justin (2026-12-14): an ornament comes back 24 h after it was hung, not at the 00:00 UTC reset.
// The session runs off UTC so a comparison that leans on the session time zone shows up as an hour
// shift; `createdAt` is a UTC timestamp without a zone, as Prisma writes it.
describe('recharges 24 hours after the hang', () => {
  beforeAll(async () => {
    await h.prisma.$executeRawUnsafe(`SET TIME ZONE 'America/Denver'`);
  });
  afterAll(async () => {
    await h.prisma.$executeRawUnsafe(`SET TIME ZONE 'UTC'`);
  });
  const todayStart = () => {
    const d = new Date();
    d.setUTCHours(0, 0, 0, 0);
    return d;
  };

  it('is recharging at T+24h-1s and ready at T+24h', async () => {
    await hang({ placer: PLACER + 10, cosmeticId: ORNAMENT, imageId: 10, ageMs: 24 * HOUR - 1000 });
    expect(await hungToday(PLACER + 10, ORNAMENT)).toBe(true);
    await hang({ placer: PLACER + 11, cosmeticId: ORNAMENT, imageId: 11, ageMs: 24 * HOUR });
    expect(await hungToday(PLACER + 11, ORNAMENT)).toBe(false);
  });

  it('a hang an hour before 00:00 UTC is still recharging after it', async () => {
    // Ready under the old daily reset, not under the rolling one (unless it is past 23:00 UTC now).
    await hang({
      placer: PLACER + 12,
      cosmeticId: ORNAMENT,
      imageId: 12,
      at: new Date(todayStart().getTime() - HOUR),
    });
    expect(await hungToday(PLACER + 12, ORNAMENT)).toBe(
      Date.now() < todayStart().getTime() + 23 * HOUR
    );
  });

  it('a hang written before readyAt keeps the old 00:00 UTC reset', async () => {
    await hang({
      placer: PLACER + 13,
      cosmeticId: ORNAMENT,
      imageId: 13,
      at: new Date(todayStart().getTime() - 1000),
      legacy: true,
    });
    expect(await hungToday(PLACER + 13, ORNAMENT)).toBe(false);
    await hang({
      placer: PLACER + 14,
      cosmeticId: ORNAMENT,
      imageId: 14,
      at: todayStart(),
      legacy: true,
    });
    expect(await hungToday(PLACER + 14, ORNAMENT)).toBe(true);
  });

  it('a hang whose readyAt was moved to now is ready (the holiday magic reset)', async () => {
    await hang({ placer: PLACER + 15, cosmeticId: ORNAMENT, imageId: 15, readyAt: new Date() });
    expect(await hungToday(PLACER + 15, ORNAMENT)).toBe(false);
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
