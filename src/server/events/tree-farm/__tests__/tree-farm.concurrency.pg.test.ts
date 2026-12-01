import { readFileSync } from 'fs';
import path from 'path';
import { PrismaClient } from '@prisma/client';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';

/**
 * placeOrnament's two race guards on a real Postgres (docs/features/holiday-tree-farm.md): the
 * tree's row lock (20 per tree) and the placer's advisory lock (once a day per ornament). A mock
 * cannot race; locks only mean something across connections. This suite gates switching
 * `treeFarm2026Line` on.
 *
 * Needs `APPDATA_TEST_DATABASE_URL` (the unit CI job's throwaway server, as in
 * model-version-gift.claim.pg.test.ts). It creates and drops its own database. Without the URL every
 * case is skipped locally, and CI fails instead (below).
 */
const URL_BASE = process.env.APPDATA_TEST_DATABASE_URL;
const DB_NAME = 'tree_farm_concurrency_test';

vi.mock('~/server/services/feature-flags.service', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getFeatureFlagsLazy: () => ({ treeFarm2026Line: true, treeFarm2026Notes: true }),
  getFeatureFlagsAsync: async () => ({ treeFarm2026Line: true, treeFarm2026Notes: true }),
}));
vi.mock('~/server/events/event-access', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getEventAccess: async () => 'open',
}));
vi.mock('~/server/services/placement-moderation.service', () => ({
  assertCanPlace: async () => undefined,
}));

const { placeOrnament } = await import('~/server/events/tree-farm/tree-farm.service');
const { TREE_CAPACITY, TREE_FARM_2026_EVENT: EVENT } = await import(
  '~/shared/constants/treefarm2026.constants'
);

describe.runIf(!!process.env.CI)('CI provides a real Postgres', () => {
  it('APPDATA_TEST_DATABASE_URL is set', () => {
    expect(URL_BASE, 'the unit job must set APPDATA_TEST_DATABASE_URL').toBeTruthy();
  });
});

const MIGRATION = path.resolve(
  __dirname,
  '../../../../../packages/civitai-db-schema/prisma/migrations/20271231181500_event_tree/migration.sql'
);
// The parts of the real schema placeOrnament touches.
const PREREQUISITES = `
  CREATE TYPE "CosmeticType" AS ENUM ('Sticker');
  CREATE TABLE "User" (
    id INTEGER PRIMARY KEY, "bannedAt" TIMESTAMP(3), "deletedAt" TIMESTAMP(3),
    flags INTEGER NOT NULL DEFAULT 0, meta JSONB NOT NULL DEFAULT '{}', muted BOOLEAN DEFAULT false
  );
  CREATE TABLE "Cosmetic" (
    id INTEGER PRIMARY KEY, "createdById" INTEGER, data JSONB, flags INTEGER NOT NULL DEFAULT 0,
    type "CosmeticType" NOT NULL
  );
  CREATE TABLE "UserCosmetic" ("userId" INTEGER NOT NULL, "cosmeticId" INTEGER NOT NULL);
  CREATE TABLE "Image" (id INTEGER PRIMARY KEY, "nsfwLevel" INTEGER NOT NULL DEFAULT 1);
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

const PLAYERS = 8;
const ORNAMENT = 501;
const pose = { x: 0.5, y: 0.5, scale: 0.1, rotation: 0 };

describe.skipIf(!URL_BASE)('Tree Farm races on Postgres', () => {
  let prisma: PrismaClient;
  let sql: Client;

  beforeAll(async () => {
    const admin = new Client({ connectionString: URL_BASE });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
    await admin.end();

    const url = new URL(URL_BASE!);
    url.pathname = `/${DB_NAME}`;
    sql = new Client({ connectionString: url.toString() });
    await sql.connect();
    await sql.query(PREREQUISITES);
    await sql.query(readFileSync(MIGRATION, 'utf8'));
    await sql.query(`INSERT INTO "User" (id) SELECT generate_series(1, ${PLAYERS})`);
    await sql.query(
      `INSERT INTO "Cosmetic" (id, data, type)
       VALUES (${ORNAMENT}, '{"event": "${EVENT}", "ornament": true}', 'Sticker')`
    );
    await sql.query(
      `INSERT INTO "UserCosmetic" ("userId", "cosmeticId")
       SELECT generate_series(1, ${PLAYERS}), ${ORNAMENT}`
    );

    url.searchParams.set('connection_limit', String(PLAYERS + 2));
    prisma = new PrismaClient({ datasourceUrl: url.toString() });
  }, 60_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await sql?.end();
  });

  beforeEach(async () => {
    await sql.query(`TRUNCATE "EventTree", "Placement", "Image" RESTART IDENTITY`);
    // Every dbWrite call the code under test makes goes to this real Postgres.
    const w = dbMock.dbWrite;
    w.$queryRaw.mockImplementation(((...a: Parameters<typeof prisma.$queryRaw>) =>
      prisma.$queryRaw(...a)) as never);
    w.$executeRaw.mockImplementation(((...a: Parameters<typeof prisma.$executeRaw>) =>
      prisma.$executeRaw(...a)) as never);
    w.$transaction.mockImplementation(((fn: never, opts: never) =>
      prisma.$transaction(fn, opts)) as never);
  });

  /** A tree on the line in `slot`, already holding `ornaments` hung by other players. */
  async function treeWith(slot: number, ornaments: number) {
    const imageId = 1000 + slot;
    await sql.query(`INSERT INTO "Image" (id) VALUES (${imageId})`);
    await sql.query(
      `INSERT INTO "EventTree" (event, status, recipe, slot, "imageId")
       VALUES ('${EVENT}', 'line', 'test', ${slot}, ${imageId})`
    );
    for (let i = 0; i < ornaments; i++)
      await sql.query(
        `INSERT INTO "Placement" (surface, "targetType", "targetId", "ownerId", "placerId", status, amount, free)
         VALUES ('sticker', 'image', ${imageId}, 0, ${9000 + i}, 'approved', 0, true)`
      );
    return imageId;
  }

  const count = async (q: string) => Number((await sql.query(q)).rows[0].n);
  const hang = (placerId: number, imageId: number) =>
    placeOrnament({
      placerId,
      imageId,
      data: { ...pose, cosmeticId: ORNAMENT },
      hasTrack: false,
    });

  it(`takes exactly one when ${PLAYERS} players race for the last slot`, async () => {
    const imageId = await treeWith(0, TREE_CAPACITY - 1);

    const outcomes = await Promise.allSettled(
      Array.from({ length: PLAYERS }, (_, i) => hang(i + 1, imageId))
    );

    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    expect(
      await count(
        `SELECT count(*) AS n FROM "Placement" WHERE "targetId" = ${imageId} AND status = 'approved'`
      )
    ).toBe(TREE_CAPACITY);
    expect((await sql.query(`SELECT status FROM "EventTree"`)).rows[0].status).toBe('full');
  });

  it('lets one player hang one ornament once a day, even on two trees at once', async () => {
    const a = await treeWith(0, 0);
    const b = await treeWith(1, 0);

    const outcomes = await Promise.allSettled([hang(1, a), hang(1, b), hang(1, a), hang(1, b)]);

    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    expect(await count(`SELECT count(*) AS n FROM "Placement" WHERE "placerId" = 1`)).toBe(1);
  });
});
