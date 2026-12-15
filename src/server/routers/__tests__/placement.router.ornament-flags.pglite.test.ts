import type { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'fs';
import path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { placementCaller } from '~/server/routers/__tests__/placement.router.test-utils';
import { getFeatureFlagsAsync } from '~/server/services/feature-flags.service';
import {
  TREE_FARM_2026_EVENT as EVENT,
  TREE_FARM_2026_STARTS_AT,
  TREE_ORNAMENT_SCALE,
} from '~/shared/constants/treefarm2026.constants';
import { testerFlag } from '~/test-utils/testerFlagFake';

/**
 * Hanging an ornament is not behind the sticker flags: a tree's placements answer to the event's
 * own flag instead. Through the real router and placeOrnament on PGlite, with `stickers` and
 * `stickerPlacement` both off for the caller. Policy: docs/features/holiday-tree-farm.md, civitai/civitai#11699.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

// The line's switch (findEventTreeByImage reads it) and the notes switch are on; every other
// Flipt key is unknown.
const FLIPT_ON = new Set(['tree-farm-2026-line', 'tree-farm-2026-notes']);
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isFliptSync: (key: string) => (FLIPT_ON.has(key) ? true : null),
}));
// Kysely reads (the tree's size row) run on the same PGlite. No KeyValue row is seeded, so the tree
// uses its compiled sizes.
const kyselyPg = vi.hoisted(() => ({
  db: undefined as unknown as PGlite,
}));
vi.mock('~/server/db/kyselyDb.lazy', async () => {
  const { fakeKyselyDbLazy } = await import('~/test-utils/kysely-raw-fake');
  const { pgliteRaw } = await import('~/server/events/__tests__/pglite-prisma');
  const run = (strings: readonly string[], ...values: unknown[]) =>
    pgliteRaw(kyselyPg.db).queryRaw(strings as TemplateStringsArray, ...values);
  return fakeKyselyDbLazy(run, run);
});
vi.mock('~/server/flipt/tester-segment', async () => {
  return (await import('~/test-utils/testerFlagFake')).testerFlagModule;
});

const MIGRATIONS = ['20271231181500_event_tree', '20280115130000_event_tree_private'].map((name) =>
  path.resolve(
    __dirname,
    `../../../../packages/civitai-db-schema/prisma/migrations/${name}/migration.sql`
  )
);
const SCHEMA = `
  CREATE TYPE "CosmeticType" AS ENUM ('Sticker');
  CREATE TABLE "User" (
    id INTEGER PRIMARY KEY, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT '2020-01-01',
    "bannedAt" TIMESTAMP(3), "deletedAt" TIMESTAMP(3), flags INTEGER NOT NULL DEFAULT 0,
    meta JSONB NOT NULL DEFAULT '{}', settings JSONB NOT NULL DEFAULT '{}', muted BOOLEAN DEFAULT false
  );
  CREATE TABLE "Cosmetic" (
    id INTEGER PRIMARY KEY, "createdById" INTEGER, name TEXT, data JSONB, flags INTEGER NOT NULL DEFAULT 0,
    type "CosmeticType" NOT NULL
  );
  CREATE TABLE "KeyValue" (key TEXT PRIMARY KEY, value JSONB NOT NULL);
  CREATE TABLE "UserCosmetic" ("userId" INTEGER NOT NULL, "cosmeticId" INTEGER NOT NULL, "claimKey" TEXT, data JSONB);
  CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Blocked');
  CREATE TABLE "Image" (
    id INTEGER PRIMARY KEY, "nsfwLevel" INTEGER NOT NULL DEFAULT 1,
    ingestion "ImageIngestionStatus" NOT NULL DEFAULT 'Scanned',
    "tosViolation" BOOLEAN NOT NULL DEFAULT false, minor BOOLEAN NOT NULL DEFAULT false,
    poi BOOLEAN NOT NULL DEFAULT false, "needsReview" TEXT,
    "acceptableMinor" BOOLEAN NOT NULL DEFAULT false,
    "modelRestricted" BOOLEAN NOT NULL DEFAULT false
  );
  CREATE TABLE "UserProfile" ("userId" INTEGER PRIMARY KEY, "profileSectionsSettings" JSONB NOT NULL DEFAULT '[]');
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
`;

const PLAYER = 42; // placementCaller's user
const ORNAMENT = 501;
const PLAIN_STICKER = 502;
const TALL_ORNAMENT = 503; // contentScale 2: its art fills twice the box, so its cap halves
const SQUAT_ORNAMENT = 504; // contentScale 0.5: its cap doubles
const TREE_IMAGE = 1000;
const OTHER_IMAGE = 2000;
const pose = { x: 0.5, y: 0.5, scale: 0.1, rotation: 0 };
const DURING_EVENT = new Date(TREE_FARM_2026_STARTS_AT.getTime() + 24 * 60 * 60 * 1000);

/** A non-moderator for whom the sticker flags are off, as everyone but moderators at launch. */
const nonMod = () => placementCaller({ features: { stickers: false, stickerPlacement: false } });
const hang = (cosmeticId: number, imageId = TREE_IMAGE, scale = pose.scale) =>
  nonMod().createSticker({ imageId, data: { ...pose, scale, cosmeticId } });
const placements = async () =>
  Number((await h.pg.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM "Placement"`)).rows[0].n);

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  // Loads the Flipt module the synchronous flag reads answer from.
  await getFeatureFlagsAsync({});
  h = await startPglitePrisma(SCHEMA);
  kyselyPg.db = h.pg;
  for (const migration of MIGRATIONS) await h.pg.exec(readFileSync(migration, 'utf8'));
});
afterAll(async () => {
  await h?.stop();
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(DURING_EVENT);
  testerFlag.reset({ testers: [PLAYER] });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 200 }))
  );

  await h.pg.exec(
    `TRUNCATE "EventTreeMember", "EventTree", "Placement", "Image", "User", "Cosmetic", "UserCosmetic",
       "UserProfile" RESTART IDENTITY`
  );
  await h.pg.exec(`INSERT INTO "User" (id) VALUES (${PLAYER})`);
  await h.pg.exec(`INSERT INTO "Image" (id) VALUES (${TREE_IMAGE}), (${OTHER_IMAGE})`);
  await h.pg.exec(
    `INSERT INTO "EventTree" (event, status, recipe, slot, "imageId")
     VALUES ('${EVENT}', 'line', 'test', 0, ${TREE_IMAGE})`
  );
  await h.pg.exec(
    `INSERT INTO "Cosmetic" (id, data, type) VALUES
       (${ORNAMENT}, '{"event": "${EVENT}", "ornament": true}', 'Sticker'),
       (${PLAIN_STICKER}, '{"url": "s.png"}', 'Sticker'),
       (${TALL_ORNAMENT}, '{"event": "${EVENT}", "ornament": true, "contentScale": 2}', 'Sticker'),
       (${SQUAT_ORNAMENT}, '{"event": "${EVENT}", "ornament": true, "contentScale": 0.5}', 'Sticker')`
  );
  await h.pg.exec(
    `INSERT INTO "UserCosmetic" ("userId", "cosmeticId") VALUES (${PLAYER}, ${ORNAMENT}), (${PLAYER}, ${PLAIN_STICKER}),
       (${PLAYER}, ${TALL_ORNAMENT}), (${PLAYER}, ${SQUAT_ORNAMENT})`
  );

  // Only these dbWrite methods reach PGlite; anything else stays a mock.
  const w = dbMock.dbWrite;
  w.$queryRaw.mockImplementation(((...a: never[]) =>
    (h.prisma.$queryRaw as (...x: never[]) => unknown)(...a)) as never);
  w.$executeRaw.mockImplementation(((...a: never[]) =>
    (h.prisma.$executeRaw as (...x: never[]) => unknown)(...a)) as never);
  w.$transaction.mockImplementation(((fn: never, opts: never) =>
    h.prisma.$transaction(fn, opts)) as never);
  w.image.findFirst.mockImplementation(((a: never) => h.prisma.image.findFirst(a)) as never);
  w.placementSuspension.findUnique.mockImplementation(((a: never) =>
    h.prisma.placementSuspension.findUnique(a)) as never);
  redisMock.redis.get.mockImplementation((async (key: string) =>
    key === `${EVENT}:line:fresh-trees` ? '77' : null) as never);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('hanging an ornament with the sticker flags off', () => {
  it('hangs an owned ornament on a tree for a non-moderator who can play', async () => {
    await hang(ORNAMENT);
    expect(await placements()).toBe(1);
  });

  it('still refuses that viewer a sticker that is not an ornament, on the tree', async () => {
    await expect(hang(PLAIN_STICKER)).rejects.toThrow('Only ornaments go on trees');
    expect(await placements()).toBe(0);
  });

  it('still refuses that viewer any sticker off a tree, ornament included', async () => {
    await expect(hang(PLAIN_STICKER, OTHER_IMAGE)).rejects.toThrow(
      'sticker placement is not available yet'
    );
    await expect(hang(ORNAMENT, OTHER_IMAGE)).rejects.toThrow(
      'sticker placement is not available yet'
    );
    expect(await placements()).toBe(0);
  });

  it('refuses the ornament to a viewer who cannot play', async () => {
    testerFlag.reset({ testers: [] });
    await expect(hang(ORNAMENT)).rejects.toThrow('The Tree Farm is closed');
    expect(await placements()).toBe(0);
  });
});

describe("hanging on a stranger's profile tree follows the placer's own flag", () => {
  const SPONSOR = 77;
  const PROFILE_TREE_IMAGE = 3000;
  const hangOnProfileTree = (treeFarm2026Profile: boolean) =>
    placementCaller({
      features: { stickers: false, stickerPlacement: false, treeFarm2026Profile },
    }).createSticker({ imageId: PROFILE_TREE_IMAGE, data: { ...pose, cosmeticId: ORNAMENT } });

  beforeEach(async () => {
    await h.pg.exec(`
      INSERT INTO "User" (id) VALUES (${SPONSOR});
      INSERT INTO "Image" (id) VALUES (${PROFILE_TREE_IMAGE});
      INSERT INTO "EventTree" (event, kind, status, recipe, "imageId", "sponsorId", "inviteCode")
        VALUES ('${EVENT}', 'private', 'private_open', 'test', ${PROFILE_TREE_IMAGE}, ${SPONSOR}, 'CODE1');
      INSERT INTO "UserProfile" ("userId", "profileSectionsSettings")
        VALUES (${SPONSOR}, '[{"key": "holiday", "enabled": true}]');
    `);
  });

  // Mods and testers try the profile tree before everyone: a visitor without the flag is refused
  // even though the planter's section is on.
  it('refuses a placer whose flag is off', async () => {
    await expect(hangOnProfileTree(false)).rejects.toThrow('Only friends invited');
    expect(await placements()).toBe(0);
  });

  it('lets a placer whose flag is on hang', async () => {
    await hangOnProfileTree(true);
    expect(await placements()).toBe(1);
  });
});

describe("an ornament's size cap follows its art", () => {
  const { max } = TREE_ORNAMENT_SCALE;

  it('refuses a tall ornament above max / contentScale, though it fits the plain max', async () => {
    await expect(hang(TALL_ORNAMENT, TREE_IMAGE, max * 0.9)).rejects.toThrow(
      `up to ${Math.round((max / 2) * 100)}%`
    );
    expect(await placements()).toBe(0);
  });

  it('accepts a squat ornament above the plain max, up to max / contentScale', async () => {
    await hang(SQUAT_ORNAMENT, TREE_IMAGE, max * 1.5);
    expect(await placements()).toBe(1);
  });
});
