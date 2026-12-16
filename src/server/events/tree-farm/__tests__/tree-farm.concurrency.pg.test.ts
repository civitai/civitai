import { readFileSync } from 'fs';
import path from 'path';
import { PrismaClient } from '@prisma/client';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';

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
const { afterPostPublish } = vi.hoisted(() => ({ afterPostPublish: vi.fn(async () => undefined) }));
vi.mock('~/server/services/post.service', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  afterPostPublish,
}));

const { placeOrnament } = await import('~/server/events/tree-farm/tree-farm.service');
const { shipDueTrees } = await import('~/server/events/tree-farm/line.service');
const { createStickerPlacement } = await import('~/server/services/sticker-placement.service');
const { SignalMessages } = await import('~/server/common/enums');
const { constants } = await import('~/server/common/constants');
const { TREE_CAPACITY, TREE_FARM_2026_EVENT: EVENT } = await import(
  '~/shared/constants/treefarm2026.constants'
);

describe.runIf(!!process.env.CI)('CI provides a real Postgres', () => {
  it('APPDATA_TEST_DATABASE_URL is set', () => {
    expect(URL_BASE, 'the unit job must set APPDATA_TEST_DATABASE_URL').toBeTruthy();
  });
});

const MIGRATIONS = [
  '20271231181500_event_tree',
  '20280109130000_event_tree_slot_ceiling',
  '20280115130000_event_tree_private',
].map((name) =>
  path.resolve(
    __dirname,
    `../../../../../packages/civitai-db-schema/prisma/migrations/${name}/migration.sql`
  )
);
const OFFICIAL = constants.system.officialUserId;
// The parts of the real schema placeOrnament and the ship path touch.
const PREREQUISITES = `
  CREATE TYPE "CosmeticType" AS ENUM ('Sticker');
  CREATE TYPE "CollectionItemStatus" AS ENUM ('ACCEPTED', 'REVIEW', 'REJECTED');
  CREATE TABLE "Post" (
    id INTEGER PRIMARY KEY, "userId" INTEGER NOT NULL DEFAULT ${OFFICIAL}, "publishedAt" TIMESTAMP(3),
    metadata JSONB
  );
  CREATE TABLE "JobQueue" ("entityType" TEXT NOT NULL, "entityId" INTEGER NOT NULL, type TEXT NOT NULL);
  CREATE TABLE "CollectionItem" (
    id SERIAL PRIMARY KEY, "collectionId" INTEGER NOT NULL, "imageId" INTEGER,
    "addedById" INTEGER, status "CollectionItemStatus" NOT NULL
  );
  CREATE TABLE "User" (
    id INTEGER PRIMARY KEY, "bannedAt" TIMESTAMP(3), "deletedAt" TIMESTAMP(3),
    flags INTEGER NOT NULL DEFAULT 0, meta JSONB NOT NULL DEFAULT '{}', muted BOOLEAN DEFAULT false
  );
  CREATE TABLE "Cosmetic" (
    id INTEGER PRIMARY KEY, "createdById" INTEGER, data JSONB, flags INTEGER NOT NULL DEFAULT 0,
    type "CosmeticType" NOT NULL
  );
  CREATE TABLE "UserCosmetic" ("userId" INTEGER NOT NULL, "cosmeticId" INTEGER NOT NULL, data JSONB);
  CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Blocked');
  CREATE TABLE "Image" (
    id INTEGER PRIMARY KEY, "userId" INTEGER NOT NULL DEFAULT ${OFFICIAL},
    "nsfwLevel" INTEGER NOT NULL DEFAULT 1,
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
    for (const migration of MIGRATIONS) await sql.query(readFileSync(migration, 'utf8'));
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
    await sql.query(
      `TRUNCATE "EventTree", "EventTreeMember", "Placement", "Image", "Post", "CollectionItem", "UserEngagement",
        "PlacementSuspension" RESTART IDENTITY`
    );
    // Only these dbWrite methods are forwarded; anything else stays a mock.
    const w = dbMock.dbWrite;
    w.$queryRaw.mockImplementation(((...a: Parameters<typeof prisma.$queryRaw>) =>
      prisma.$queryRaw(...a)) as never);
    w.$executeRaw.mockImplementation(((...a: Parameters<typeof prisma.$executeRaw>) =>
      prisma.$executeRaw(...a)) as never);
    w.$transaction.mockImplementation(((fn: never, opts: never) =>
      prisma.$transaction(fn, opts)) as never);
    w.image.findFirst.mockImplementation(((a: never) => prisma.image.findFirst(a)) as never);
    w.placementSuspension.findUnique.mockImplementation(((a: never) =>
      prisma.placementSuspension.findUnique(a)) as never);
    // The Fresh Trees collection id, as the line caches it; the collection is not in this schema.
    redisMock.redis.get.mockImplementation((async (key: string) =>
      key === `${EVENT}:line:fresh-trees` ? '77' : null) as never);
    afterPostPublish.mockClear();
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

  const reasons = (outcomes: PromiseSettledResult<unknown>[]) =>
    outcomes.flatMap((o) => (o.status === 'rejected' ? [(o.reason as Error).message] : []));
  const count = async (q: string) => Number((await sql.query(q)).rows[0].n);
  const hung: { placementId: number; ornaments: number; full: boolean; shipsAt: Date | null }[] =
    [];
  const hang = (placerId: number, imageId: number) =>
    placeOrnament({
      placerId,
      imageId,
      data: { ...pose, cosmeticId: ORNAMENT },
      hasTrack: false,
      onHung: ({ row, ornaments, full, shipsAt }) =>
        void hung.push({ placementId: row.id, ornaments, full, shipsAt }),
    });

  it(`takes exactly one when ${PLAYERS} players race for the last slot`, async () => {
    const imageId = await treeWith(0, TREE_CAPACITY - 1);

    hung.length = 0;
    const outcomes = await Promise.allSettled(
      Array.from({ length: PLAYERS }, (_, i) => hang(i + 1, imageId))
    );

    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    // The live push: once, for the committed hang only, filling the tree with its ship time.
    const winner = outcomes.find((o) => o.status === 'fulfilled') as PromiseFulfilledResult<{
      placementId: number;
    }>;
    expect(hung).toEqual([
      {
        placementId: winner.value.placementId,
        ornaments: TREE_CAPACITY,
        full: true,
        shipsAt: expect.any(Date),
      },
    ]);
    // Refused by the rule, not by a lock timeout or a pool error that would also leave one winner.
    expect(reasons(outcomes)).toEqual(
      Array(PLAYERS - 1).fill(expect.stringMatching(/This tree is full|loading onto the truck/))
    );
    expect(
      await count(
        `SELECT count(*) AS n FROM "Placement" WHERE "targetId" = ${imageId} AND status = 'approved'`
      )
    ).toBe(TREE_CAPACITY);
    expect((await sql.query(`SELECT status FROM "EventTree"`)).rows[0].status).toBe('full');
  });

  it('keeps a committed hang when its live push throws', async () => {
    const imageId = await treeWith(0, 0);

    const placed = await placeOrnament({
      placerId: 1,
      imageId,
      data: { ...pose, cosmeticId: ORNAMENT },
      hasTrack: false,
      onHung: () => {
        throw new Error('signals down');
      },
    });

    expect(placed).toMatchObject({ status: 'approved', ornaments: 1 });
    expect(
      await count(`SELECT count(*) AS n FROM "Placement" WHERE id = ${placed.placementId}`)
    ).toBe(1);
  });

  it('pushes a hang placed through createStickerPlacement to the line, once', async () => {
    const imageId = await treeWith(0, 0);
    const sent = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(
      async () => new Response(null, { status: 200 })
    );
    vi.stubGlobal('fetch', sent);
    try {
      const place = () =>
        createStickerPlacement({
          placerId: 1,
          imageId,
          data: { ...pose, cosmeticId: ORNAMENT },
          spendType: 'yellow',
        });
      await place();
      // The same ornament again today is refused, and a refused hang pushes nothing.
      await expect(place()).rejects.toThrow('That ornament is still recharging');

      // Hangs go out once per window: wait past it. Both hangs fall in one window, so a pushed
      // refusal would show as a second hang in the batch, not as a second send.
      await vi.waitFor(() => expect(sent).toHaveBeenCalled(), { timeout: 5_000 });
      expect(sent.mock.calls.map(([url]) => url)).toEqual([
        expect.stringMatching(new RegExp(`/signals/${SignalMessages.TreeFarmHung}$`)),
      ]);
      const body = JSON.parse(String(sent.mock.calls[0][1]?.body));
      expect(body).not.toHaveProperty('hangs');
      expect(body.placement.placerId).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('lets one player hang one ornament once a day, even on two trees at once', async () => {
    const a = await treeWith(0, 0);
    const b = await treeWith(1, 0);

    const outcomes = await Promise.allSettled([hang(1, a), hang(1, b), hang(1, a), hang(1, b)]);

    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    expect(reasons(outcomes)).toEqual(Array(3).fill('That ornament is still recharging'));
    expect(await count(`SELECT count(*) AS n FROM "Placement" WHERE "placerId" = 1`)).toBe(1);
  });

  // Deterministic, not a race: the state a second caller is in when it claimed the tree before the
  // first finished. publishTree's own guard (shipDoneAt) must keep that to one publish.
  it('publishes a shipped tree once, even when it is claimed a second time', async () => {
    const imageId = await treeWith(0, TREE_CAPACITY);
    await sql.query(`INSERT INTO "Post" (id) VALUES (${imageId})`);
    const loadedIn = `status = 'full', "postId" = ${imageId}, "fullAt" = now() - interval '5 minutes'`;
    await sql.query(`UPDATE "EventTree" SET ${loadedIn}`);

    const [{ id }] = (await sql.query(`SELECT id FROM "EventTree"`)).rows;
    await expect(shipDueTrees()).resolves.toMatchObject({ shipped: 1, published: [id] });
    await sql.query(`UPDATE "EventTree" SET ${loadedIn}, slot = 0`);
    // Shipped again but not published: viewers must re-read the shipped list, not add the tree.
    await expect(shipDueTrees()).resolves.toMatchObject({ shipped: 1, published: null });

    expect(afterPostPublish).toHaveBeenCalledTimes(1);
    expect(await count(`SELECT count(*) AS n FROM "CollectionItem"`)).toBe(1);
    expect((await sql.query(`SELECT status FROM "EventTree"`)).rows[0].status).toBe('shipped');
  });

  // The real scan gate, not a stub: a tree whose image fails it at ship time never publishes.
  it('does not publish a tree whose image fails the gate', async () => {
    const imageId = await treeWith(0, TREE_CAPACITY);
    await sql.query(`INSERT INTO "Post" (id) VALUES (${imageId})`);
    await sql.query(
      `UPDATE "EventTree" SET status = 'full', "postId" = ${imageId}, "fullAt" = now() - interval '5 minutes'`
    );
    await sql.query(`UPDATE "Image" SET "tosViolation" = true WHERE id = ${imageId}`);

    await shipDueTrees();

    expect(afterPostPublish).not.toHaveBeenCalled();
    expect(await count(`SELECT count(*) AS n FROM "CollectionItem"`)).toBe(0);
    expect((await sql.query(`SELECT status, "failReason" FROM "EventTree"`)).rows[0]).toEqual({
      status: 'failed',
      failReason: 'gate at ship',
    });
  });

  it('refuses a player with suspended placement privileges', async () => {
    const imageId = await treeWith(0, 0);
    await sql.query(`INSERT INTO "PlacementSuspension" ("userId") VALUES (1)`);

    await expect(hang(1, imageId)).rejects.toThrow('your placement privileges are suspended');
    expect(await count(`SELECT count(*) AS n FROM "Placement"`)).toBe(0);
  });

  // Check 5 of the private-trees plan: the publish half, which needs a second connection.
  it("publishes a shipped private tree into Fresh Trees as its sponsor's post", async () => {
    const imageId = await treeWith(0, TREE_CAPACITY);
    await sql.query(`INSERT INTO "Post" (id) VALUES (${imageId})`);
    await sql.query(
      `UPDATE "EventTree" SET kind = 'private', slot = NULL, status = 'private_full', "sponsorId" = 1,
        "postId" = ${imageId}, "fullAt" = now() - interval '5 minutes'`
    );

    const [{ id }] = (await sql.query(`SELECT id FROM "EventTree"`)).rows;
    await expect(shipDueTrees()).resolves.toMatchObject({ shipped: 1, published: [id] });

    expect(afterPostPublish).toHaveBeenCalledWith({ postId: imageId, userId: 1 });
    expect(afterPostPublish).toHaveBeenCalledTimes(1);
    expect(
      (await sql.query(`SELECT "collectionId", "imageId" FROM "CollectionItem"`)).rows
    ).toEqual([{ collectionId: 77, imageId }]);
    expect((await sql.query(`SELECT "userId" FROM "Post" WHERE id = ${imageId}`)).rows).toEqual([
      { userId: 1 },
    ]);
  });
});
