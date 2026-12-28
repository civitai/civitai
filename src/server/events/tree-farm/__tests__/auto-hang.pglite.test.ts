import type * as FliptClient from '~/server/flipt/client';
import type { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'fs';
import path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { testerFlag } from '~/test-utils/testerFlagFake';
import { UserFlag } from '~/shared/constants/user-flags.constants';

/**
 * Civchan's tick against the real EventTree migrations and the real hang path. Flipt and Redis are
 * faked at the process boundary, and membership (an auth-hub call) is passed in; everything else runs.
 * The clock is faked, and PGlite's now() follows it, so "today" and "this hour" agree on both sides.
 * The rules pinned here (hourly cap, fairness, eligibility, opt-outs, tree order) were decided in
 * civitai/civitai#12345.
 */

vi.setConfig({ hookTimeout: 120_000, testTimeout: 120_000 });

const fx = vi.hoisted(() => ({
  pg: null as unknown as PGlite,
  flags: {} as Record<string, boolean>,
  members: new Set<number>(),
}));
vi.mock('~/server/flipt/tester-segment', async () => {
  return (await import('~/test-utils/testerFlagFake')).testerFlagModule;
});
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFliptSync: (key: string) => fx.flags[key] ?? null,
}));
vi.mock('~/server/db/kyselyDb', () => {
  const db = pgliteKysely(() => fx.pg);
  return { kyselyRead: db, kyselyWrite: db };
});

const {
  assertCanTurnOnAutoHang,
  autoHangOnSql,
  autoHangsPerHourKey,
  getMyAutoHangOptOuts,
  getMyCivchanHangsToday,
  getMyTreeFarmWithAutoHang,
  runAutoHangTick,
  setAutoHang,
  setOrnamentAutoHang,
} = await import('~/server/events/tree-farm/auto-hang.service');
const isMember = async (id: number) => fx.members.has(id);
const { AUTO_HANG_KNOBS_KEY } = await import('~/server/events/tree-farm/tuning');
const { constants } = await import('~/server/common/constants');
const { OnboardingSteps } = await import('~/server/common/enums');
const { CosmeticFlag } = await import('~/shared/constants/cosmetic-flags.constants');
const { TREE_FARM_2026_EVENT: EVENT } = await import('~/shared/constants/treefarm2026.constants');
// The flag registry reads Flipt through a module it loads once; let that settle before any tick.
await import('~/server/services/feature-flags.service');
await new Promise((r) => setTimeout(r, 0));

const RUN = 'tree-farm-2026-auto-hang-run';
const LINE = 'tree-farm-2026-line';

const MIGRATIONS = path.resolve(
  __dirname,
  '../../../../../packages/civitai-db-schema/prisma/migrations'
);
const migration = (name: string) =>
  readFileSync(path.join(MIGRATIONS, name, 'migration.sql'), 'utf8');

// Postgres now() follows the test clock: a public now() ahead of pg_catalog's, made before the tables
// so their DEFAULT now() binds to it too.
const PREREQUISITES = `
  CREATE FUNCTION public.now() RETURNS timestamptz LANGUAGE sql STABLE AS $$
    SELECT coalesce(nullif(current_setting('test.now', true), '')::timestamptz, pg_catalog.clock_timestamp())
  $$;
  SET search_path = public, pg_catalog;
  CREATE TYPE "CosmeticType" AS ENUM ('Sticker');
  CREATE TYPE "CollectionItemStatus" AS ENUM ('ACCEPTED', 'REVIEW', 'REJECTED');
  CREATE TABLE "Post" (id INTEGER PRIMARY KEY, "userId" INTEGER NOT NULL, "publishedAt" TIMESTAMP(3),
    availability TEXT NOT NULL DEFAULT 'Public');
  CREATE TABLE "CollectionItem" (
    id SERIAL PRIMARY KEY, "collectionId" INTEGER NOT NULL, "imageId" INTEGER,
    "addedById" INTEGER, status "CollectionItemStatus" NOT NULL
  );
  CREATE TABLE "User" (
    id INTEGER PRIMARY KEY, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT '2020-01-01',
    "bannedAt" TIMESTAMP(3), "deletedAt" TIMESTAMP(3), flags INTEGER NOT NULL DEFAULT 0,
    meta JSONB NOT NULL DEFAULT '{}', muted BOOLEAN DEFAULT false, settings JSONB NOT NULL DEFAULT '{}',
    onboarding INTEGER NOT NULL DEFAULT 0, "emailVerified" TIMESTAMP(3)
  );
  CREATE TABLE "Cosmetic" (
    id INTEGER PRIMARY KEY, "createdById" INTEGER, data JSONB, flags INTEGER NOT NULL DEFAULT 0,
    type "CosmeticType" NOT NULL, name TEXT
  );
  CREATE TABLE "UserCosmetic" (
    "userId" INTEGER NOT NULL, "cosmeticId" INTEGER NOT NULL, "claimKey" TEXT NOT NULL DEFAULT 'claimed',
    data JSONB, "obtainedAt" TIMESTAMP(3) NOT NULL DEFAULT now(), PRIMARY KEY ("userId", "cosmeticId", "claimKey")
  );
  CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Blocked');
  CREATE TABLE "Image" (
    id INTEGER PRIMARY KEY, "userId" INTEGER NOT NULL, url TEXT, width INTEGER, height INTEGER,
    type TEXT NOT NULL DEFAULT 'image', "nsfwLevel" INTEGER NOT NULL DEFAULT 1,
    ingestion "ImageIngestionStatus" NOT NULL DEFAULT 'Scanned',
    "tosViolation" BOOLEAN NOT NULL DEFAULT false, minor BOOLEAN NOT NULL DEFAULT false,
    poi BOOLEAN NOT NULL DEFAULT false, "needsReview" TEXT,
    "acceptableMinor" BOOLEAN NOT NULL DEFAULT false,
    "modelRestricted" BOOLEAN NOT NULL DEFAULT false
  );
  CREATE TABLE "UserEngagement" ("userId" INTEGER NOT NULL, "targetUserId" INTEGER NOT NULL, type TEXT NOT NULL);
  CREATE TABLE "PlacementSuspension" (
    "userId" INTEGER PRIMARY KEY, reason TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
    "createdById" INTEGER
  );
  CREATE TABLE "Placement" (
    id SERIAL PRIMARY KEY, surface TEXT NOT NULL, "targetType" TEXT NOT NULL,
    "targetId" INTEGER NOT NULL, "ownerId" INTEGER NOT NULL, "placerId" INTEGER NOT NULL,
    data JSONB NOT NULL DEFAULT '{}', status TEXT NOT NULL, amount INTEGER NOT NULL,
    free BOOLEAN NOT NULL DEFAULT false, "sellerId" INTEGER, track JSONB, "removedBy" TEXT,
    "spendType" TEXT, "feeWaived" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now(), "expiresAt" TIMESTAMP(3),
    "resolvedAt" TIMESTAMP(3), "resolvedById" INTEGER, "takenDownAt" TIMESTAMP(3),
    "takenDownById" INTEGER, "metricCountedAt" TIMESTAMP(3), "metricClaimedAt" TIMESTAMP(3),
    "metricAttempts" INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE "KeyValue" (key text PRIMARY KEY, value jsonb NOT NULL);
  -- Prisma stamps createdAt itself, from the real clock; the hang must carry the test's.
  CREATE FUNCTION stamp_now() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN NEW."createdAt" := now(); RETURN NEW; END $$;
  CREATE TRIGGER placement_now BEFORE INSERT ON "Placement" FOR EACH ROW EXECUTE FUNCTION stamp_now();
`;

const OFFICIAL = constants.system.officialUserId;
/** Every fixture ornament id is ORNAMENT_BASE + n. */
const ORNAMENT_BASE = 600;
const ORNAMENT_COUNT = 40;
const RATED = ORNAMENT_BASE + 39;
const WITHHELD = ORNAMENT_BASE + 38;
/** 10:30 UTC on an event day: a 70-tick run crosses one clock hour. */
const T0 = new Date('2026-12-14T10:30:00.000Z');
const MINUTE = 60_000;

let h: Awaited<ReturnType<typeof startPglitePrisma>>;
beforeAll(async () => {
  h = await startPglitePrisma(PREREQUISITES);
  fx.pg = h.pg;
  for (const name of [
    '20271231181500_event_tree',
    '20280109130000_event_tree_slot_ceiling',
    '20280115130000_event_tree_private',
  ])
    await h.pg.exec(migration(name));
  await h.pg.exec(`
    INSERT INTO "Cosmetic" (id, data, type, flags)
    SELECT ${ORNAMENT_BASE} + g, '{"event": "${EVENT}", "ornament": true}', 'Sticker',
      CASE WHEN ${ORNAMENT_BASE} + g = ${RATED} THEN ${CosmeticFlag.SfwPlacementsOnly} ELSE 0 END
    FROM generate_series(0, ${ORNAMENT_COUNT - 1}) g;
  `);
});
afterAll(async () => {
  await h?.stop();
});

/** A Redis hash, the only commands the hourly count uses. */
const hash = new Map<string, number>();
let lastOrnamentReadUsers: number[][] = [];

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  await at(T0.getTime());
  testerFlag.reset({ public: true });
  fx.flags = { [RUN]: true, [LINE]: true };
  fx.members = new Set();
  lastOrnamentReadUsers = [];

  const w = dbMock.dbWrite;
  for (const db of [dbMock.dbRead, w])
    for (const m of ['$executeRaw', '$executeRawUnsafe', '$queryRawUnsafe'] as const)
      db[m].mockImplementation(((...args: never[]) =>
        (h.prisma[m] as (...a: never[]) => unknown)(...args)) as never);
  // The due-ornament read, recorded so a test can count the players it touched.
  for (const db of [dbMock.dbRead, w])
    db.$queryRaw.mockImplementation(((strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = Array.from(strings as ArrayLike<string>).join('?');
      if (text.includes('HAVING bool_and')) lastOrnamentReadUsers.push(values[0] as number[]);
      return (h.prisma.$queryRaw as (...a: unknown[]) => unknown)(strings, ...values);
    }) as never);
  w.$transaction.mockImplementation(((fn: never, opts: never) =>
    h.prisma.$transaction(fn, opts)) as never);
  w.image.findFirst.mockImplementation(((a: never) => h.prisma.image.findFirst(a)) as never);
  w.image.findMany.mockImplementation(((a: never) => h.prisma.image.findMany(a)) as never);
  w.placementSuspension.findUnique.mockImplementation(((a: never) =>
    h.prisma.placementSuspension.findUnique(a)) as never);
  w.keyValue.findUnique.mockImplementation(((a: never) =>
    h.prisma.keyValue.findUnique(a)) as never);
  dbMock.dbRead.cosmetic.findMany.mockImplementation((async (a: {
    where?: { id?: { in?: number[] } };
  }) => {
    const ids = a?.where?.id?.in ?? [];
    return (
      await h.pg.query<{ id: number; flags: number }>(
        `SELECT id, flags FROM "Cosmetic" WHERE id = ANY($1::int[])`,
        [ids]
      )
    ).rows.map((c) => ({
      id: c.id,
      name: `o${c.id}`,
      type: 'Sticker',
      source: 'Event',
      flags: c.flags,
      data: { event: EVENT, ornament: true, url: `o${c.id}.png` },
    }));
  }) as never);
  dbMock.dbRead.cosmeticShopItem.findMany.mockResolvedValue([
    {
      cosmeticId: WITHHELD,
      addedById: 7,
      status: 'Rejected',
      meta: { displayApproved: false },
      rejectionReason: 'withheld',
      cosmetic: { createdById: 7 },
    },
  ] as never);

  hash.clear();
  const r = redisMock.redis;
  r.hGet.mockImplementation((async (key: string, field: string) => {
    const v = hash.get(`${key}|${field}`);
    return v === undefined ? null : String(v);
  }) as never);
  r.hIncrBy.mockImplementation((async (key: string, field: string, by: number) => {
    const v = (hash.get(`${key}|${field}`) ?? 0) + by;
    hash.set(`${key}|${field}`, v);
    return v;
  }) as never);
  r.hSet.mockImplementation((async (key: string, fields: Record<string, string>) => {
    for (const [f, v] of Object.entries(fields)) hash.set(`${key}|${f}`, Number(v));
    return Object.keys(fields).length;
  }) as never);
  r.hGetAll.mockImplementation((async (key: string) =>
    Object.fromEntries(
      [...hash]
        .filter(([k]) => k.startsWith(`${key}|`))
        .map(([k, v]) => [k.slice(key.length + 1), String(v)])
    )) as never);
  r.hDel.mockImplementation((async (key: string, fields: string | string[]) => {
    for (const f of [fields].flat()) hash.delete(`${key}|${f}`);
    return 1;
  }) as never);
  r.expire.mockImplementation((async () => 1) as never);

  await h.pg.exec(
    `TRUNCATE "EventTree", "EventTreeMember", "Placement", "Image", "Post", "User", "UserCosmetic",
       "KeyValue" RESTART IDENTITY CASCADE`
  );
});
afterEach(() => {
  vi.useRealTimers();
});

async function at(ms: number) {
  vi.setSystemTime(ms);
  await h.pg.query(`SELECT set_config('test.now', $1, false)`, [new Date(ms).toISOString()]);
}

const rows = async <T>(q: string) => (await h.pg.query<T>(q)).rows;

const knobs = (k: Record<string, unknown>) =>
  h.pg.query(
    `INSERT INTO "KeyValue" (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [AUTO_HANG_KNOBS_KEY, JSON.stringify(k)]
  );

/** A player who can play, with Civchan on (or off), holding `ornaments` (cosmetic offsets). */
async function player(id: number, ornaments: number[], { on = true } = {}) {
  await h.pg.query(
    `INSERT INTO "User" (id, settings, onboarding, "emailVerified") VALUES ($1, $2, $3, now())`,
    [id, on ? { treeFarmAutoHang: { [EVENT]: true } } : {}, OnboardingSteps.Buzz]
  );
  if (ornaments.length)
    await h.pg.query(
      `INSERT INTO "UserCosmetic" ("userId", "cosmeticId")
       SELECT $1, ${ORNAMENT_BASE} + o FROM unnest($2::int[]) o`,
      [id, ornaments]
    );
}
const range = (n: number, from = 0) => Array.from({ length: n }, (_, i) => from + i);

/** A line tree at `slot`, holding `ornaments` human hangs. */
async function lineTree(slot: number, ornaments = 0) {
  const imageId = 1000 + slot;
  await h.pg.exec(`
    INSERT INTO "Image" (id, "userId") VALUES (${imageId}, ${OFFICIAL});
    INSERT INTO "Post" (id, "userId") VALUES (${imageId}, ${OFFICIAL});
    INSERT INTO "EventTree" (event, status, kind, recipe, "imageId", "postId", slot)
      VALUES ('${EVENT}', 'line', 'line', 'test', ${imageId}, ${imageId}, ${slot});
  `);
  await humanHangs(imageId, ornaments);
  return imageId;
}
const humanHangs = (imageId: number, n: number) =>
  n &&
  h.pg.exec(
    `INSERT INTO "Placement" (surface, "targetType", "targetId", "ownerId", "placerId", status, amount, free, data)
     SELECT 'sticker', 'image', ${imageId}, 0, 9000 + g, 'approved', 0, true,
       jsonb_build_object('event', '${EVENT}', 'cosmeticId', 1, 'x', 0.5, 'y', 0.5)
     FROM generate_series(1, ${n}) g`
  );

const botHangs = (where = 'true') =>
  rows<{ placerId: number; cosmeticId: number; targetId: number; createdAt: Date }>(
    `SELECT "placerId", (data ->> 'cosmeticId')::int AS "cosmeticId", "targetId", "createdAt"
     FROM "Placement" WHERE data ->> 'autoHung' = 'true' AND ${where} ORDER BY id`
  );
const onTree = async (imageId: number) =>
  Number(
    (
      await rows<{ n: number }>(
        `SELECT count(*)::int AS n FROM "Placement" WHERE "targetId" = ${imageId}`
      )
    )[0].n
  );

function fillAfterFirstHang(imageId: number) {
  const incr = redisMock.redis.hIncrBy.getMockImplementation()!;
  redisMock.redis.hIncrBy.mockImplementationOnce((async (...args: Parameters<typeof incr>) => {
    await humanHangs(imageId, 1);
    return incr(...args);
  }) as never);
}

const tick = (deps?: Parameters<typeof runAutoHangTick>[0]) =>
  runAutoHangTick({ onHung: vi.fn(), isMember, ...deps });

describe('Civchan over many ticks', () => {
  it('keeps the hourly cap, spreads hangs evenly over players and trees', async () => {
    // 5 players x 8 due ornaments: 11 owned (eligible without membership), 3 opted out.
    for (const id of range(5, 1)) {
      await player(id, range(11));
      for (const o of [8, 9, 10]) await setOrnamentAutoHang(id, ORNAMENT_BASE + o, false);
    }
    const trees = [await lineTree(1), await lineTree(2), await lineTree(3)];
    await knobs({ perHourMax: 12, playersPerHangPerTick: 1 });

    const perTick: { budget: number; hung: number }[] = [];
    for (let i = 0; i < 70; i++) {
      await at(T0.getTime() + i * MINUTE);
      const r = await tick();
      perTick.push({ budget: r.budget, hung: r.hung });
    }

    const hangs = await botHangs();
    const byHour = new Map<number, number>();
    for (const p of hangs) {
      const hour = p.createdAt.getUTCHours();
      byHour.set(hour, (byHour.get(hour) ?? 0) + 1);
    }
    // Hours 10 and 11 each reach the cap and none passes it.
    expect(Object.fromEntries(byHour)).toEqual({ 10: 12, 11: 12 });
    // Every tick hung all it was given: 5 a tick (one per player) until the hour's cap binds.
    expect(perTick.every((t) => t.hung === t.budget)).toBe(true);
    expect(perTick[0]).toEqual({ budget: 5, hung: 5 });
    // Round robin: no player ever more than one hang ahead of another.
    const perUser = range(5, 1).map((id) => hangs.filter((p) => p.placerId === id).length);
    expect(Math.max(...perUser) - Math.min(...perUser)).toBeLessThanOrEqual(1);
    // Every player is spread over all three trees before any tree takes a second of theirs.
    for (const id of range(5, 1)) {
      const on = hangs.filter((p) => p.placerId === id).map((p) => p.targetId);
      expect(new Set(on.slice(0, 3)).size).toBe(Math.min(on.length, 3));
    }
    expect(new Set(hangs.map((p) => p.targetId))).toEqual(new Set(trees));
  });

  it('grows the budget with the players opted in', async () => {
    await lineTree(1);
    await knobs({ perHourMax: 1000, playersPerHangPerTick: 2 });
    for (const id of range(2, 1)) await player(id, []);
    expect((await tick()).budget).toBe(1);
    for (const id of range(18, 3)) await player(id, []);
    expect((await tick()).budget).toBe(10);
  });
});

describe('what Civchan leaves alone, beside what she hangs in the same tick', () => {
  it('skips opted-out, hidden and ineligible ornaments while hanging the rest', async () => {
    // Player 1: 12 ornaments. 0 opted out; 1 held twice, one row opted out; the rated and the
    // withheld ones are hidden from the event.
    await player(1, [...range(10), 38, 39]);
    await h.pg.exec(
      `INSERT INTO "UserCosmetic" ("userId", "cosmeticId", "claimKey", data)
       VALUES (1, ${ORNAMENT_BASE + 1}, 'box', '{"autoHang": false}')`
    );
    await setOrnamentAutoHang(1, ORNAMENT_BASE, false);
    // Player 2: 3 ornaments, not a member: not eligible. Player 3: the same, a member: eligible.
    await player(2, range(3, 20));
    await player(3, range(3, 25));
    fx.members.add(3);
    // Player 4 has Civchan off.
    await player(4, range(11, 0), { on: false });
    await lineTree(1);
    await lineTree(2);
    await knobs({ perHourMax: 1000, playersPerHangPerTick: 1, maxPerTick: 1000 });

    for (let i = 0; i < 12; i++) {
      await at(T0.getTime() + i * MINUTE);
      await tick();
    }

    const hung = (await botHangs()).map((p) => [p.placerId, p.cosmeticId - ORNAMENT_BASE]);
    expect(
      hung
        .filter(([u]) => u === 1)
        .map(([, o]) => o)
        .sort((a, b) => a - b)
    ).toEqual(range(8, 2));
    expect(hung.filter(([u]) => u === 2)).toEqual([]);
    expect(
      hung
        .filter(([u]) => u === 3)
        .map(([, o]) => o)
        .sort()
    ).toEqual([25, 26, 27]);
    expect(hung.filter(([u]) => u === 4)).toEqual([]);
  });

  it('drops an ornament a person already hung today and hangs the same player next one', async () => {
    await player(1, range(11));
    const tree = await lineTree(1);
    // A hang of ornament 0 today that never wrote lastHungAt: placeOrnament refuses it, not the read.
    await h.pg.exec(
      `INSERT INTO "Placement" (surface, "targetType", "targetId", "ownerId", "placerId", status, amount, free, data)
       VALUES ('sticker', 'image', ${tree}, 0, 1, 'approved', 0, true,
         '{"event": "${EVENT}", "cosmeticId": ${ORNAMENT_BASE}, "waiver": "event"}')`
    );
    await knobs({ perHourMax: 1000, playersPerHangPerTick: 1 });

    const r = await tick();

    expect(r.refusedByCode).toEqual({ hungToday: 1 });
    expect((await botHangs()).map((p) => p.cosmeticId - ORNAMENT_BASE)).toEqual([1]);
  });

  // The tick reads switches once; a player who switches her off mid-tick must not be hung after.
  function afterFirstHang(fn: () => Promise<unknown>) {
    const incr = redisMock.redis.hIncrBy.getMockImplementation()!;
    redisMock.redis.hIncrBy.mockImplementationOnce((async (...args: Parameters<typeof incr>) => {
      await fn();
      return incr(...args);
    }) as never);
  }

  it('stops hanging for players who turn her off during the tick', async () => {
    for (const id of range(3, 1)) await player(id, range(11));
    await lineTree(1);
    await knobs({ perHourMax: 1000, playersPerHangPerTick: 1, maxPerTick: 1000 });
    afterFirstHang(() => Promise.all(range(3, 1).map((id) => setAutoHang(id, false))));

    const r = await tick();

    expect({ hung: r.hung, bot: (await botHangs()).length }).toEqual({ hung: 1, bot: 1 });
    expect(r.refusedByCode).toEqual({ autoHangOff: 3 });
  });

  it('passes over a player the event is closed to and hangs the players behind them', async () => {
    for (const id of range(3, 1)) await player(id, range(11));
    await lineTree(1);
    await knobs({ perHourMax: 1000, playersPerHangPerTick: 1, maxPerTick: 3 });
    // The event closed to everyone but a testers rollout: player 1, first in the queue, is outside it.
    testerFlag.reset({ testers: [2, 3] });

    const r = await tick();

    expect([...new Set((await botHangs()).map((b) => b.placerId))]).toEqual([2, 3]);
    expect(r.refusedByCode).toEqual({ eventClosed: 1 });
  });

  it('skips ornaments opted out during the tick', async () => {
    for (const id of range(3, 1)) await player(id, range(11));
    await lineTree(1);
    await knobs({ perHourMax: 1000, playersPerHangPerTick: 1, maxPerTick: 1000 });
    afterFirstHang(() => h.pg.exec(`UPDATE "UserCosmetic" SET data = '{"autoHang": false}'`));

    const r = await tick();

    expect({ hung: r.hung, bot: (await botHangs()).length }).toEqual({ hung: 1, bot: 1 });
    expect(Object.keys(r.refusedByCode)).toEqual(['optedOut']);
  });

  it('keeps the off switch for a player who has her on after her UI flag stops covering them', async () => {
    await player(1, range(11));
    await player(2, range(11), { on: false });
    const slice = async (id: number) =>
      (await getMyTreeFarmWithAutoHang(id, false, isMember)).autoHang;
    expect((await slice(1))?.on).toBe(true);
    expect(await slice(2)).toBeNull();
  });

  // Due 20 hours after her last hang of it, not at 00:00 UTC: the read leaves it out until then, so
  // placeOrnament never has to refuse it.
  it('leaves an ornament out until 20 hours after its last hang', async () => {
    await player(1, range(1));
    fx.members.add(1);
    await lineTree(1);
    // No skip window, so the 23:59 tick that finds nothing due does not hold her off the next one.
    await knobs({ perHourMax: 1000, skipUnhangableMs: 0 });
    await at(T0.getTime());
    expect(await tick()).toMatchObject({ hung: 1 });

    // Left out by the read: a refusal here would mean the read offered it and placeOrnament said no.
    await at(T0.getTime() + 20 * 60 * MINUTE - MINUTE);
    const early = await tick();
    expect(early.hung).toBe(0);
    expect(early.refusedByCode).toEqual({});

    await at(T0.getTime() + 20 * 60 * MINUTE);
    expect(await tick()).toMatchObject({ hung: 1 });
  });

  it('hangs nothing with the run flag off, then hangs with it on', async () => {
    await player(1, range(11));
    await lineTree(1);
    await knobs({ perHourMax: 1000 });
    fx.flags[RUN] = false;
    expect(await tick()).toMatchObject({ skipped: 'off', hung: 0 });
    fx.flags[RUN] = true;
    expect(await tick()).toMatchObject({ hung: 1 });
  });

  it('hangs nothing when the hour count cannot be read, then hangs once it can', async () => {
    await player(1, range(11));
    await lineTree(1);
    await knobs({ perHourMax: 1000 });
    redisMock.redis.hGet.mockRejectedValueOnce(new Error('redis down'));
    expect(await tick()).toMatchObject({ skipped: 'hour count unreadable', hung: 0 });
    expect(await tick()).toMatchObject({ hung: 1 });
    expect([...hash.entries()]).toEqual([[expect.stringContaining(autoHangsPerHourKey), 1]]);
  });
});

describe('knobs', () => {
  it('hangs nothing before a moderator sets the hourly cap, and applies a new cap at the next tick', async () => {
    await player(1, range(11));
    await player(2, range(11));
    await lineTree(1);
    expect(await tick()).toMatchObject({ budget: 0, hung: 0 });
    await knobs({ perHourMax: 1, playersPerHangPerTick: 1 });
    expect(await tick()).toMatchObject({ hung: 1 });
    await knobs({ perHourMax: 3, playersPerHangPerTick: 1 });
    expect(await tick()).toMatchObject({ budget: 2, hung: 2 });
  });

  it("keeps the hour's cap from Placement when the Redis count is lost", async () => {
    for (const id of range(3, 1)) await player(id, range(11));
    await lineTree(1);
    await knobs({ perHourMax: 4, playersPerHangPerTick: 1 });
    expect(await tick()).toMatchObject({ hung: 3 });
    hash.clear();
    await at(T0.getTime() + MINUTE);
    expect(await tick()).toMatchObject({ budget: 1, hung: 1 });
  });

  it('falls back on one bad field while the good ones apply', async () => {
    await player(1, range(11));
    await player(2, range(11));
    await lineTree(1);
    await knobs({ perHourMax: 1000, playersPerHangPerTick: 1, maxPerTick: 'lots' });
    expect(await tick()).toMatchObject({ budget: 2, hung: 2 });
  });
});

describe('tree choice', () => {
  const placed = async () => (await botHangs()).map((p) => p.targetId);

  it('starts on the fullest tree, or the emptiest with most-room', async () => {
    await player(1, range(11));
    const [a, b] = [await lineTree(1, 5), await lineTree(2, 15)];
    await lineTree(3, 10);
    await knobs({ perHourMax: 1000 });
    await tick();
    expect(await placed()).toEqual([b]);

    await at(T0.getTime() + MINUTE);
    await knobs({ perHourMax: 1000, treeOrder: 'most-room' });
    await tick();
    expect(await placed()).toEqual([b, a]);
  });

  it('moves to the nearest slot when her tree fills, the higher one on a tie', async () => {
    await player(1, range(11));
    await player(2, range(11));
    const [low, mid, high] = [await lineTree(1, 2), await lineTree(2, 19), await lineTree(3, 2)];
    await knobs({ perHourMax: 1000, playersPerHangPerTick: 1 });
    await tick();
    expect(await placed()).toEqual([mid, high]);
    expect(await onTree(low)).toBe(2);
  });

  // Spreading over stacking is a product decision (civitai/civitai#12505): a player with few ornaments
  // helps more trees ship. Stacking fills trees faster; ask the event owner before restoring it.
  it("spreads one player's ornaments over trees without theirs, then stacks once every tree has one", async () => {
    await player(1, range(11));
    const [low, mid, high] = [await lineTree(1, 5), await lineTree(2, 10), await lineTree(3, 5)];
    await knobs({ perHourMax: 1000, playersPerHangPerTick: 1 });

    for (let i = 0; i < 4; i++) {
      await at(T0.getTime() + i * MINUTE);
      await tick();
    }

    // Civchan's tree (fullest, mid) first, then the nearest without the player's (higher on a tie),
    // then the last. With one of theirs on every tree, the hang goes on Civchan's tree.
    expect(await placed()).toEqual([mid, high, low, mid]);
  });

  it('spreads two hangs of one player within one tick, before any re-read', async () => {
    await player(1, range(11));
    await player(2, []);
    const [a, b] = [await lineTree(1, 10), await lineTree(2, 5)];
    await lineTree(3, 5);
    await knobs({ perHourMax: 1000, playersPerHangPerTick: 1, refetchMs: 50_000 });

    const r = await tick();

    expect(r).toMatchObject({ budget: 2, hung: 2 });
    expect(await placed()).toEqual([a, b]);
  });

  it('keeps her tree when a spread-to tree fills', async () => {
    await player(1, range(11));
    await player(2, range(11));
    const [a, b] = [await lineTree(1, 2), await lineTree(2, 19)];
    await lineTree(3, 5);
    await h.pg.exec(
      `INSERT INTO "Placement" (surface, "targetType", "targetId", "ownerId", "placerId", status, amount, free, data)
       VALUES ('sticker', 'image', ${a}, 0, 1, 'approved', 0, true,
         '{"event": "${EVENT}", "cosmeticId": ${ORNAMENT_BASE + 10}}')`
    );
    await knobs({ perHourMax: 1000, playersPerHangPerTick: 1, treeOrder: 'most-room' });

    await tick();

    // Player 1 spreads from a (emptiest) to b and fills it; player 2 still hangs on a, not on the
    // tree nearest b.
    expect(await placed()).toEqual([b, a]);
  });

  it('spreads past a tree the player hung on themself, not only her hangs', async () => {
    await player(1, range(11));
    const [a, b] = [await lineTree(1, 10), await lineTree(2, 5)];
    await h.pg.exec(
      `INSERT INTO "Placement" (surface, "targetType", "targetId", "ownerId", "placerId", status, amount, free, data)
       VALUES ('sticker', 'image', ${a}, 0, 1, 'approved', 0, true,
         '{"event": "${EVENT}", "cosmeticId": ${ORNAMENT_BASE + 10}}')`
    );
    await knobs({ perHourMax: 1000, playersPerHangPerTick: 1 });

    await tick();

    expect(await placed()).toEqual([b]);
  });

  it('re-reads after a full refusal and hangs on the next tree in the same tick, losing no hang', async () => {
    for (const id of range(3, 1)) await player(id, range(11));
    const [first, second] = [await lineTree(1, 18), await lineTree(2, 5)];
    await knobs({ perHourMax: 1000, playersPerHangPerTick: 1, refetchMs: 50_000 });
    // A person fills her tree between her first and second hang, after her last read. The tick
    // awaits the hourly increment after each hang, so the fill lands before her next one.
    fillAfterFirstHang(first);

    const r = await tick();

    expect(r).toMatchObject({ budget: 3, hung: 3, refusedByCode: { full: 1 } });
    expect(await placed()).toEqual([first, second, second]);
    expect(await onTree(first)).toBe(20);
  });

  it('with refetchMs 0 re-reads before every hang, so the same fill is never refused', async () => {
    for (const id of range(3, 1)) await player(id, range(11));
    const [first, second] = [await lineTree(1, 18), await lineTree(2, 5)];
    await knobs({ perHourMax: 1000, playersPerHangPerTick: 1, refetchMs: 0 });
    fillAfterFirstHang(first);

    const r = await tick();

    expect(r).toMatchObject({ hung: 3 });
    expect(r.refusedByCode).toEqual({});
    expect(await placed()).toEqual([first, second, second]);
  });
});

describe('read shape', () => {
  it('reads ornaments for about the budget of players, not everyone opted in', async () => {
    await h.pg.exec(`
      INSERT INTO "User" (id, settings, onboarding, "emailVerified")
      SELECT g, '{"treeFarmAutoHang": {"${EVENT}": true}}', ${OnboardingSteps.Buzz}, now()
      FROM generate_series(1, 1000) g;
      INSERT INTO "UserCosmetic" ("userId", "cosmeticId")
      SELECT u, ${ORNAMENT_BASE} + o FROM generate_series(1, 1000) u, generate_series(0, 10) o;
    `);
    await lineTree(1);
    await knobs({ perHourMax: 10, playersPerHangPerTick: 1 });

    const r = await tick();

    expect(r).toMatchObject({ optedIn: 1000, budget: 10, hung: 10 });
    expect(lastOrnamentReadUsers.flat()).toHaveLength(10);
  });
});

describe('players with nothing left for her', () => {
  it('leaves them out of ticks for skipUnhangableMs, and a toggle brings them back at once', async () => {
    fx.members.add(1);
    await player(1, []);
    await player(2, range(11));
    await lineTree(1);
    await knobs({ perHourMax: 1000, playersPerHangPerTick: 1, maxPerTick: 1 });
    const checked = async (ms: number) => {
      lastOrnamentReadUsers = [];
      await at(T0.getTime() + ms);
      await tick();
      return lastOrnamentReadUsers.flat().includes(1);
    };

    expect(await checked(0)).toBe(true);
    expect(await checked(60_000)).toBe(false);
    expect(await checked(900_000)).toBe(true);
    expect(await checked(960_000)).toBe(false);
    await setAutoHang(1, true);
    expect(await checked(1_020_000)).toBe(true);
  });
});

describe('the opted-in read', () => {
  it('uses the partial index, which a coalesce() around the predicate would lose', async () => {
    await h.pg.exec(
      migration('20280121120000_user_tree_farm_auto_hang_idx').replace(/CONCURRENTLY /, '')
    );
    await h.pg.exec(`
      INSERT INTO "User" (id, settings) SELECT g, '{}' FROM generate_series(1, 2000) g;
      ANALYZE "User";
    `);
    const predicate = autoHangOnSql();
    const plan = async (where: string) => {
      await h.pg.exec('SET enable_seqscan = off');
      const out = (
        await rows<{ 'QUERY PLAN': string }>(`EXPLAIN SELECT u.id FROM "User" u WHERE ${where}`)
      )
        .map((r) => r['QUERY PLAN'])
        .join('\n');
      await h.pg.exec('RESET enable_seqscan');
      return out;
    };
    // A bound value would not match the index text.
    expect(predicate.values).toEqual([]);
    const bare = predicate.sql;

    expect(await plan(bare)).toContain('User_treeFarmAutoHang_idx');
    expect(await plan(`coalesce(${bare}, false)`)).not.toContain('User_treeFarmAutoHang_idx');
  });
});

describe('the switches', () => {
  it('lets an eligible player turn her on only with both flags on', async () => {
    await player(1, range(11), { on: false });
    await expect(assertCanTurnOnAutoHang(1, true, isMember)).resolves.toBeUndefined();
    await expect(assertCanTurnOnAutoHang(1, false, isMember)).rejects.toThrow('not available yet');
    fx.flags[RUN] = false;
    await expect(assertCanTurnOnAutoHang(1, true, isMember)).rejects.toThrow('not available yet');
  });

  it('refuses "on" to a player who is not eligible, beside a member who is', async () => {
    await player(1, range(3), { on: false });
    await player(2, range(3), { on: false });
    fx.members.add(2);
    await expect(assertCanTurnOnAutoHang(1, true, isMember)).rejects.toThrow("can't hang for you");
    await expect(assertCanTurnOnAutoHang(2, true, isMember)).resolves.toBeUndefined();
  });

  // Product decision: the points flag takes credit, not play; a memorial still stops her.
  it('lets a points-excluded player turn her on, but not a memorialized one', async () => {
    await player(1, range(11), { on: false });
    await player(2, range(11), { on: false });
    await h.pg.query(`UPDATE "User" SET flags = $1 WHERE id = 1`, [
      UserFlag.ExcludeFromEventPoints,
    ]);
    await h.pg.query(`UPDATE "User" SET flags = $1 WHERE id = 2`, [
      UserFlag.ExcludeFromEventPoints | UserFlag.Memorialized,
    ]);
    await expect(assertCanTurnOnAutoHang(1, true, isMember)).resolves.toBeUndefined();
    await expect(assertCanTurnOnAutoHang(2, true, isMember)).rejects.toThrow("can't hang for you");
  });

  it.each([
    ['banned', `"bannedAt" = now()`],
    ['deleted', `"deletedAt" = now()`],
    ['muted', `muted = true`],
  ])('refuses "on" to a %s player', async (_, set) => {
    await player(1, range(11), { on: false });
    await h.pg.exec(`UPDATE "User" SET ${set} WHERE id = 1`);
    await expect(assertCanTurnOnAutoHang(1, true, isMember)).rejects.toThrow("can't hang for you");
  });

  it('keeps per-ornament opt-outs through the master switch going off and on', async () => {
    await player(1, range(11), { on: false });
    await setOrnamentAutoHang(1, ORNAMENT_BASE + 4, false);
    await setAutoHang(1, true);
    await setAutoHang(1, false);
    await setAutoHang(1, true);
    expect([...(await getMyAutoHangOptOuts(1))]).toEqual([ORNAMENT_BASE + 4]);
    const [{ on }] = await rows<{ on: boolean }>(
      `SELECT ${autoHangOnSql().sql} AS on FROM "User" u WHERE u.id = 1`
    );
    expect(on).toBe(true);
  });
});

describe('the hung-today list', () => {
  it('lists exactly the hangs "I hung N" counts, a removed one marked, nobody else\'s', async () => {
    await knobs({ perHourMax: 1000, playersPerHangPerTick: 1, maxPerTick: 1000 });
    await player(1, range(11));
    await player(2, range(11));
    const tree = await lineTree(1);
    await h.pg.exec(`UPDATE "EventTree" SET "stagedAt" = now() WHERE "imageId" = ${tree};
      UPDATE "Image" SET url = 'tree-art' WHERE id = ${tree}`);
    for (let i = 0; i < 3; i++) {
      await at(T0.getTime() + i * MINUTE);
      await tick();
    }
    const [gone] = await rows<{ cosmeticId: number }>(
      `UPDATE "Placement" SET status = 'removed', "removedBy" = 'owner'
       WHERE id = (SELECT min(id) FROM "Placement" WHERE "placerId" = 1 AND data ->> 'autoHung' = 'true')
       RETURNING (data ->> 'cosmeticId')::int AS "cosmeticId"`
    );
    // A hang she did not make is not hers to list.
    await h.pg
      .exec(`INSERT INTO "Placement" (surface, "targetType", "targetId", "ownerId", "placerId", status, amount, free, data)
      VALUES ('sticker', 'image', ${tree}, 0, 1, 'approved', 0, true,
        jsonb_build_object('event', '${EVENT}', 'cosmeticId', ${ORNAMENT_BASE}, 'x', 0.5, 'y', 0.5))`);

    const list = await getMyCivchanHangsToday(1);
    const { hungByCivchanToday } = (await getMyTreeFarmWithAutoHang(1, true, isMember)).autoHang!;
    expect(hungByCivchanToday).toBeGreaterThan(1);
    expect(list).toHaveLength(hungByCivchanToday);
    expect(list.filter((hang) => hang.removed).map((hang) => hang.cosmeticId)).toEqual([
      gone.cosmeticId,
    ]);
    expect(new Set(list.map((hang) => hang.imageId))).toEqual(new Set([tree]));
    expect(list.every((hang) => (hang.treeNumber ?? 0) > 0 && hang.treeStatus === 'line')).toBe(
      true
    );
    // The tree passes the line's image rule (she hung on it), so its picture is listed.
    expect(list.every((hang) => hang.imageUrl !== null)).toBe(true);
    const order = list.map((hang) => hang.placementId);
    expect(order).toEqual([...order].sort((a, b) => b - a));

    // Shipped, but its post not yet published: its image page would 404, so no picture or link yet.
    await h.pg.exec(
      `UPDATE "EventTree" SET status = 'shipped', slot = NULL, "shippedAt" = now() WHERE "imageId" = ${tree}`
    );
    const shipping = await getMyCivchanHangsToday(1);
    expect(shipping.map((hang) => [hang.treeStatus, hang.imageUrl])).toEqual(
      list.map(() => ['shipping', null])
    );
    await h.pg.exec(
      `UPDATE "Post" SET "publishedAt" = now() - interval '1 minute' WHERE id = ${tree}`
    );
    const shipped = await getMyCivchanHangsToday(1);
    expect(shipped.map((hang) => [hang.treeStatus, hang.imageUrl])).toEqual(
      list.map(() => ['shipped', 'tree-art'])
    );
    // A Private post's image page is closed to players, so it lists like an unpublished one.
    await h.pg.exec(`UPDATE "Post" SET availability = 'Private' WHERE id = ${tree}`);
    const hidden = await getMyCivchanHangsToday(1);
    expect(hidden.map((hang) => [hang.treeStatus, hang.imageUrl])).toEqual(
      list.map(() => ['shipping', null])
    );
    await h.pg.exec(`UPDATE "Post" SET availability = 'Public' WHERE id = ${tree}`);

    // Pulled for moderation since: every row stays, so the count still agrees, but not its picture.
    await h.pg.exec(`UPDATE "Image" SET "tosViolation" = true WHERE id = ${tree}`);
    const pulled = await getMyCivchanHangsToday(1);
    expect(pulled.map((hang) => [hang.placementId, hang.imageUrl])).toEqual(
      list.map((hang) => [hang.placementId, null])
    );
  });
});
