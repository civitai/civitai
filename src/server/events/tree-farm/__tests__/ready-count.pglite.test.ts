import { readFileSync } from 'fs';
import path from 'path';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';

/**
 * The event strip's "N ready to hang" after a real hang: placeOrnament against PGlite, the count
 * read through the same cache the strip reads. Ids are invented.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

// The process boundaries placeOrnament reaches past PGlite: Flipt for event access, and the
// key-value pool the ornament scale is read on (a failed read serves the default scale).
vi.mock('~/server/flipt/tester-segment', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isFliptOnForTesters: async () => true,
  isFliptPublic: async () => true,
}));
vi.mock('~/server/db/kyselyDb.lazy', () => ({
  loadKyselyDb: () => Promise.reject(new Error('no key-value pool in this test')),
}));

const { placeOrnament, getMyReadyCount, getMyTreeFarm } = await import(
  '~/server/events/tree-farm/tree-farm.service'
);
const { TREE_FARM_2026_EVENT: EVENT, TREE_FARM_2026_STARTS_AT } = await import(
  '~/shared/constants/treefarm2026.constants'
);

const MIGRATIONS = ['20271231181500_event_tree', '20280115130000_event_tree_private'].map((name) =>
  path.resolve(
    __dirname,
    `../../../../../packages/civitai-db-schema/prisma/migrations/${name}/migration.sql`
  )
);
const SCHEMA = `
  CREATE TYPE "CosmeticType" AS ENUM ('Sticker');
  CREATE TABLE "User" (
    id int PRIMARY KEY, "bannedAt" timestamp(3), "deletedAt" timestamp(3),
    flags int NOT NULL DEFAULT 0, meta jsonb NOT NULL DEFAULT '{}', muted boolean DEFAULT false
  );
  CREATE TABLE "Cosmetic" (
    id int PRIMARY KEY, name text NOT NULL DEFAULT 'x', "createdById" int, data jsonb,
    flags int NOT NULL DEFAULT 0, type "CosmeticType" NOT NULL
  );
  CREATE TABLE "UserCosmetic" (
    "userId" int NOT NULL, "cosmeticId" int NOT NULL, "claimKey" text NOT NULL DEFAULT 'claimed',
    data jsonb, "obtainedAt" timestamp(3) NOT NULL DEFAULT now()
  );
  CREATE TABLE "Image" (
    id int PRIMARY KEY, "nsfwLevel" int NOT NULL DEFAULT 1, ingestion text NOT NULL DEFAULT 'Scanned',
    "tosViolation" boolean NOT NULL DEFAULT false, minor boolean NOT NULL DEFAULT false,
    poi boolean NOT NULL DEFAULT false, "needsReview" text,
    "acceptableMinor" boolean NOT NULL DEFAULT false, "modelRestricted" boolean NOT NULL DEFAULT false
  );
  CREATE TABLE "UserEngagement" ("userId" int NOT NULL, "targetUserId" int NOT NULL, type text NOT NULL);
  CREATE TABLE "PlacementSuspension" (
    "userId" int PRIMARY KEY, reason text, "createdAt" timestamp(3) NOT NULL DEFAULT now(),
    "createdById" int
  );
  CREATE TABLE "Placement" (
    id serial PRIMARY KEY, surface text NOT NULL, "targetType" text NOT NULL,
    "targetId" int NOT NULL, "ownerId" int NOT NULL, "placerId" int NOT NULL,
    data jsonb NOT NULL DEFAULT '{}', status text NOT NULL, amount int NOT NULL,
    free boolean NOT NULL DEFAULT false, "sellerId" int, track jsonb, "removedBy" text,
    "spendType" text, "feeWaived" boolean NOT NULL DEFAULT false,
    "createdAt" timestamp(3) NOT NULL DEFAULT now(), "expiresAt" timestamp(3),
    "resolvedAt" timestamp(3), "resolvedById" int, "takenDownAt" timestamp(3),
    "takenDownById" int, "metricCountedAt" timestamp(3), "metricClaimedAt" timestamp(3),
    "metricAttempts" int NOT NULL DEFAULT 0
  );
`;

const PLAYER = 1;
const ORNAMENTS = [501, 502];
const IMAGE = 1000;

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(SCHEMA);
  for (const migration of MIGRATIONS) await h.pg.exec(readFileSync(migration, 'utf8'));
});
afterAll(async () => {
  vi.useRealTimers();
  await h?.stop();
});
beforeEach(async () => {
  // Inside the event, whenever this runs.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(TREE_FARM_2026_STARTS_AT.getTime() + 24 * 60 * 60 * 1000));
  // The service reads dbRead and dbWrite; both are the PGlite client here, so the replica is never behind.
  for (const db of [dbMock.dbRead, dbMock.dbWrite]) {
    db.$queryRaw.mockImplementation(((...a: never[]) =>
      (h.prisma.$queryRaw as (...b: never[]) => unknown)(...a)) as never);
    db.$executeRaw.mockImplementation(((...a: never[]) =>
      (h.prisma.$executeRaw as (...b: never[]) => unknown)(...a)) as never);
  }
  dbMock.dbWrite.$transaction.mockImplementation(((fn: (tx: unknown) => unknown) =>
    h.prisma.$transaction((tx) => fn(tx) as never)) as never);
  dbMock.dbWrite.image.findFirst.mockImplementation(((a: never) =>
    h.prisma.image.findFirst(a)) as never);
  dbMock.dbWrite.placementSuspension.findUnique.mockImplementation(((a: never) =>
    h.prisma.placementSuspension.findUnique(a)) as never);

  const store = new Map<string, unknown>();
  redisMock.redis.packed.get.mockImplementation(async (key: string) => store.get(key) ?? null);
  redisMock.redis.packed.set.mockImplementation(async (key: string, value: unknown) => {
    store.set(key, value);
    return 'OK';
  });
  redisMock.redis.setNxKeepTtlWithEx.mockResolvedValue(true as never);
  redisMock.redis.get.mockImplementation((async (key: string) =>
    key === `${EVENT}:line:fresh-trees` ? '77' : null) as never);

  await h.pg.exec(
    `TRUNCATE "User", "Cosmetic", "UserCosmetic", "Image", "Placement", "EventTreeMember", "EventTree" RESTART IDENTITY`
  );
  await h.pg.exec(`INSERT INTO "User" (id) VALUES (${PLAYER})`);
  for (const id of ORNAMENTS) {
    await h.pg.query(`INSERT INTO "Cosmetic" (id, data, type) VALUES ($1, $2, 'Sticker')`, [
      id,
      JSON.stringify({ event: EVENT, ornament: true }),
    ]);
    await h.pg.exec(
      `INSERT INTO "UserCosmetic" ("userId", "cosmeticId") VALUES (${PLAYER}, ${id})`
    );
  }
  await h.pg.exec(`INSERT INTO "Image" (id) VALUES (${IMAGE})`);
  await h.pg.exec(
    `INSERT INTO "EventTree" (event, status, recipe, slot, "imageId") VALUES ('${EVENT}', 'line', 'test', 0, ${IMAGE})`
  );
});

it('drops the cached strip count as soon as a hang commits', async () => {
  expect(await getMyReadyCount(PLAYER)).toBe(2);

  await placeOrnament({
    placerId: PLAYER,
    imageId: IMAGE,
    data: { x: 0.5, y: 0.5, scale: 0.1, rotation: 0, cosmeticId: ORNAMENTS[0] },
    hasTrack: false,
  });

  // Inside the 5 min TTL: without the refresh after commit, this is the cached 2.
  expect(await getMyReadyCount(PLAYER)).toBe(1);
});

// "Your ornaments" shows two rows of the newest first; the order is the server's within each
// hangable/spent group. These times sort differently from id ascending (the old order) and from
// the id tie-break, so either fallback fails here.
it('lists ornaments newest obtained first', async () => {
  await h.pg.query(`INSERT INTO "Cosmetic" (id, data, type) VALUES (503, $1, 'Sticker')`, [
    JSON.stringify({ event: EVENT, ornament: true }),
  ]);
  await h.pg.exec(`INSERT INTO "UserCosmetic" ("userId", "cosmeticId") VALUES (${PLAYER}, 503)`);
  await h.pg.exec(`
    UPDATE "UserCosmetic" SET "obtainedAt" = CASE "cosmeticId"
      WHEN 501 THEN '2026-12-03' WHEN 503 THEN '2026-12-02' ELSE '2026-12-01' END::timestamp
  `);

  const { ornaments } = await getMyTreeFarm(PLAYER);
  expect(ornaments.map((o) => o.cosmeticId)).toEqual([501, 503, 502]);

  // Claimed again under a second claimKey: that newer claim is what counts.
  await h.pg.exec(`
    INSERT INTO "UserCosmetic" ("userId", "cosmeticId", "claimKey", "obtainedAt")
    VALUES (${PLAYER}, 502, 'box-1', '2026-12-04')
  `);
  const again = await getMyTreeFarm(PLAYER);
  expect(again.ornaments.map((o) => o.cosmeticId)).toEqual([502, 501, 503]);
});

it('gives the hung ornament its own readyAt, 20 hours after the hang, read back from the placement', async () => {
  const before = Date.now();
  await placeOrnament({
    placerId: PLAYER,
    imageId: IMAGE,
    data: { x: 0.5, y: 0.5, scale: 0.1, rotation: 0, cosmeticId: ORNAMENTS[0] },
    hasTrack: false,
  });
  const after = Date.now();

  const mine = await getMyTreeFarm(PLAYER);
  const hung = mine.ornaments.find((o) => o.cosmeticId === ORNAMENTS[0]);
  const other = mine.ornaments.find((o) => o.cosmeticId === ORNAMENTS[1]);
  const RECHARGE = 20 * 60 * 60 * 1000;
  expect(hung?.readyAt?.getTime()).toBeGreaterThanOrEqual(before + RECHARGE);
  expect(hung?.readyAt?.getTime()).toBeLessThanOrEqual(after + RECHARGE);
  expect(other?.readyAt).toBeNull();
  expect(mine.nextReadyAt).toEqual(hung?.readyAt);
});
