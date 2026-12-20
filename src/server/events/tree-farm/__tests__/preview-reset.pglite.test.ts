import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { constants } from '~/server/common/constants';
import { SignalMessages } from '~/server/common/enums';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import {
  resetSteps as realSteps,
  resetTreeFarmPreview,
} from '~/server/events/tree-farm/preview-reset.service';
import {
  hungTodaySql,
  ORNAMENT_RECHARGE_MS,
  ornamentPlacementData,
} from '~/server/events/tree-farm/ornament-row';
import { TREE_FARM_MILESTONES } from '~/server/events/tree-farm/boards.service';
import { Prisma } from '@prisma/client';
import {
  TREE_FARM_2026_EVENT as EVENT,
  TREE_FARM_2026_MILESTONE_KEY,
  TREE_FARM_2026_STARTS_AT as START,
} from '~/shared/constants/treefarm2026.constants';

// The reset busts the line, which tells viewers over signals: the request is answered and kept here.
const signalsSent = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(
  async () => new Response(null, { status: 200 })
);
vi.stubGlobal('fetch', signalsSent);

/**
 * The reset before launch, on a real Postgres: what it selects, what it keeps, and the read-back
 * guard. The ornament takedown is the real write. Unpublish and uncollect are the app's services
 * (takeDownPost, removeCollectionItems), tested in their own files; here they are
 * stand-ins doing the same row change. A takedown that does nothing is the positive control for the
 * guard. Ids invented.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const SCHEMA = `
  CREATE TABLE "EventTree" (
    id int PRIMARY KEY, event text NOT NULL, status text NOT NULL, "imageId" int, "postId" int,
    "fullAt" timestamp(3), "shippedAt" timestamp(3), "shipDoneAt" timestamp(3),
    slot int, "stagedAt" timestamp(3)
  );
  CREATE TABLE "Post" (id int PRIMARY KEY, "publishedAt" timestamp(3));
  CREATE TABLE "CollectionItem" (
    id serial PRIMARY KEY, "collectionId" int NOT NULL, "imageId" int NOT NULL
  );
  CREATE TABLE "Placement" (
    id serial PRIMARY KEY, surface text NOT NULL, "targetType" text NOT NULL, "targetId" int NOT NULL,
    "placerId" int NOT NULL, free boolean NOT NULL DEFAULT true, status text NOT NULL,
    data jsonb NOT NULL, "createdAt" timestamp(3) NOT NULL DEFAULT now(), "removedBy" text,
    "takenDownAt" timestamp(3), "takenDownById" int
  );
  CREATE TABLE "Cosmetic" (
    id int PRIMARY KEY, name text NOT NULL, type text NOT NULL DEFAULT 'Badge',
    source text NOT NULL, data jsonb NOT NULL DEFAULT '{}',
    "availableStart" timestamp(3), "availableEnd" timestamp(3), "availableQuery" text
  );
  CREATE TABLE "KeyValue" (key text PRIMARY KEY, value jsonb NOT NULL);
  -- Read by the line refresh the reset ends with.
  CREATE TABLE "Image" (
    id int PRIMARY KEY, url text, width int, height int, "nsfwLevel" int, type text
  );
`;

const MOD = 7;
const OFFICIAL = constants.system.officialUserId;
const COLLECTION = 900;
const BEFORE_START = new Date(START.getTime() - 24 * 60 * 60 * 1000);
const AFTER_START = new Date(START.getTime() + 60 * 60 * 1000);
// Trees: 1 shipped in the preview; 2 shipped and published in the preview, then failed by the repair;
// 3 on the line; 4 full; 5 ready; 6 shipped after START; 7 and 8 another event's; 9 failed off the line.
const TREES = [
  {
    id: 1,
    status: 'shipped',
    shippedAt: BEFORE_START,
    published: true,
    collected: true,
    ornaments: 1,
  },
  { id: 2, status: 'failed', shippedAt: BEFORE_START, published: true, collected: true },
  { id: 3, status: 'line', ornaments: 3 },
  { id: 4, status: 'full', ornaments: 20 },
  { id: 5, status: 'ready' },
  { id: 6, status: 'shipped', shippedAt: AFTER_START, published: true, collected: true },
  { id: 7, status: 'line', ornaments: 2, event: 'other' },
  { id: 8, status: 'shipped', shippedAt: BEFORE_START, published: true, event: 'other' },
  { id: 9, status: 'failed', ornaments: 1 },
] as const;
const image = (treeId: number) => 500 + treeId;
const post = (treeId: number) => 700 + treeId;

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(SCHEMA);
});
afterAll(async () => {
  await h?.stop();
});

beforeEach(async () => {
  for (const root of [dbMock.dbRead, dbMock.dbWrite]) {
    root.$queryRaw.mockImplementation(((...args: never[]) =>
      (h.prisma.$queryRaw as (...a: never[]) => unknown)(...args)) as never);
    root.$executeRaw.mockImplementation(((...args: never[]) =>
      (h.prisma.$executeRaw as (...a: never[]) => unknown)(...args)) as never);
    root.$transaction.mockImplementation(((fn: (tx: unknown) => unknown) =>
      h.prisma.$transaction((tx) => fn(tx) as never)) as never);
  }
  dbMock.dbRead.collection.findFirst.mockResolvedValue({ id: COLLECTION } as never);

  await h.pg.exec(`TRUNCATE "EventTree", "Post", "CollectionItem", "Placement", "Cosmetic"`);
  let placer = 1;
  for (const t of TREES) {
    const shippedAt = 'shippedAt' in t ? t.shippedAt : null;
    await h.pg.query(
      `INSERT INTO "EventTree" (id, event, status, "imageId", "postId", "shippedAt", "shipDoneAt", "fullAt")
       VALUES ($1, $2, $3, $4, $5, $6, $6, $7)`,
      [
        t.id,
        'event' in t ? t.event : EVENT,
        t.status,
        image(t.id),
        post(t.id),
        shippedAt,
        t.status === 'full' ? new Date() : null,
      ]
    );
    await h.pg.query(`INSERT INTO "Post" (id, "publishedAt") VALUES ($1, $2)`, [
      post(t.id),
      'published' in t ? shippedAt : null,
    ]);
    if ('collected' in t)
      await h.pg.query(`INSERT INTO "CollectionItem" ("collectionId", "imageId") VALUES ($1, $2)`, [
        COLLECTION,
        image(t.id),
      ]);
    for (let i = 0; i < ('ornaments' in t ? t.ornaments : 0); i++)
      await h.pg.query(
        `INSERT INTO "Placement" (surface, "targetType", "targetId", "placerId", status, data)
         VALUES ('sticker', 'image', $1, $2, 'approved', $3)`,
        [
          image(t.id),
          placer++,
          JSON.stringify(
            ornamentPlacementData({
              cosmeticId: 31,
              pose: { x: 0.5, y: 0.5, scale: 0.2, rotation: 0 },
              treeId: t.id,
              readyAt: new Date(Date.now() + ORNAMENT_RECHARGE_MS).toISOString(),
            })
          ),
        ]
      );
  }
  // A placement awaiting an answer is not an ornament on the tree, and is left alone.
  await h.pg.query(
    `INSERT INTO "Placement" (surface, "targetType", "targetId", "placerId", status, data)
     VALUES ('sticker', 'image', $1, 99, 'pending', '{}')`,
    [image(3)]
  );
});

/** Stand-ins making the row change each service makes. */
const steps = (o: { skipTakeDown?: boolean; lineOn?: boolean } = {}) => ({
  ...realSteps,
  lineOn: async () => !!o.lineOn,
  unpublish: async (postId: number) => {
    await h.pg.query(`UPDATE "Post" SET "publishedAt" = NULL WHERE id = $1`, [postId]);
    return { takenDown: true };
  },
  uncollect: async (collectionId: number, imageIds: number[]) => {
    await h.pg.query(
      `DELETE FROM "CollectionItem" WHERE "collectionId" = $1 AND "imageId" = ANY($2::int[])`,
      [collectionId, imageIds]
    );
    return { collectionId, itemId: imageIds[0], type: 'Image' as const };
  },
  ...(o.skipTakeDown ? { takeDown: async () => undefined } : {}),
});

// Placers are numbered in tree order: tree 1's one ornament is placer 1, tree 3's start at 2.
const PLACER_ON_TREE_3 = 2;
const rows = async (sql: string) => (await h.pg.query(sql)).rows as Record<string, unknown>[];
const NOW = new Date(START.getTime() - 60 * 60 * 1000);

describe('resetTreeFarmPreview', () => {
  it('a dry run lists exactly the preview rows and changes nothing', async () => {
    const result = await resetTreeFarmPreview({ moderatorId: MOD, now: NOW, steps: steps() });
    expect(result.after).toBeNull();
    expect(result.before.publishedPosts.sort()).toEqual([post(1), post(2)]);
    expect(result.before.collectedImages.sort()).toEqual([image(1), image(2)]);
    expect(result.before.ornaments).toHaveLength(25);
    expect(result.before.fullTrees).toBe(1);
    expect(await rows(`SELECT id FROM "Post" WHERE "publishedAt" IS NULL ORDER BY id`)).toEqual(
      [3, 4, 5, 7, 9].map((t) => ({ id: post(t) }))
    );
    expect(
      await rows(`SELECT COUNT(*)::int AS n FROM "Placement" WHERE status = 'approved'`)
    ).toEqual([{ n: 27 }]);
  });

  it('a real run empties the open trees and unpublishes preview trees, keeping the ready buffer and live trees', async () => {
    signalsSent.mockClear();
    const result = await resetTreeFarmPreview({
      moderatorId: MOD,
      dryRun: false,
      now: NOW,
      steps: steps(),
    });
    expect(result.after?.unstampedTrees).toBe(0);
    // Viewers on the line are told to re-read it.
    await vi.waitFor(() =>
      expect(signalsSent.mock.calls.map(([url]) => url)).toContainEqual(
        expect.stringMatching(new RegExp(`/signals/${SignalMessages.TreeFarmLine}$`))
      )
    );
    // The reset rewrites the line read and pushes its count; a bust alone pushed none.
    const [, linePush] = signalsSent.mock.calls.find(([url]) =>
      url.endsWith(`/signals/${SignalMessages.TreeFarmLine}`)
    )!;
    expect(JSON.parse(String(linePush?.body))).toMatchObject({ treesShipped: expect.any(Number) });
    expect(await rows(`SELECT id, status, "fullAt" FROM "EventTree" ORDER BY id`)).toEqual([
      { id: 1, status: 'shipped', fullAt: null },
      { id: 2, status: 'failed', fullAt: null },
      { id: 3, status: 'line', fullAt: null },
      { id: 4, status: 'line', fullAt: null },
      { id: 5, status: 'ready', fullAt: null },
      { id: 6, status: 'shipped', fullAt: null },
      { id: 7, status: 'line', fullAt: null },
      { id: 8, status: 'shipped', fullAt: null },
      { id: 9, status: 'failed', fullAt: null },
    ]);
    // Tree 6 shipped after START, tree 8 is another event's: both still published.
    expect(await rows(`SELECT id FROM "Post" WHERE "publishedAt" IS NOT NULL ORDER BY id`)).toEqual(
      [{ id: post(6) }, { id: post(8) }]
    );
    expect(await rows(`SELECT "imageId" FROM "CollectionItem"`)).toEqual([{ imageId: image(6) }]);
    // Taken off as the tree's owner; another event's ornaments and the pending placement stay.
    expect(
      await rows(
        `SELECT status, "removedBy", "takenDownById", "takenDownAt" IS NOT NULL AS "takenDown",
           COUNT(*)::int AS n
         FROM "Placement" GROUP BY 1, 2, 3, 4 ORDER BY 1, 2`
      )
    ).toEqual([
      { status: 'approved', removedBy: null, takenDownById: null, takenDown: false, n: 2 },
      { status: 'pending', removedBy: null, takenDownById: null, takenDown: false, n: 1 },
      { status: 'removed', removedBy: 'owner', takenDownById: OFFICIAL, takenDown: true, n: 25 },
    ]);
  });

  // Already unpublished and uncollected, no ornaments anywhere: only the missing stamp is left, and
  // the line's repair would publish the tree at launch without it.
  it('a preview tree shipped but not finished publishing is stamped done, so the repair never republishes it', async () => {
    await h.pg.exec(`UPDATE "EventTree" SET "shipDoneAt" = NULL WHERE id = 1`);
    await h.pg.exec(`UPDATE "Post" SET "publishedAt" = NULL WHERE id IN (${post(1)}, ${post(2)})`);
    await h.pg.exec(`DELETE FROM "CollectionItem" WHERE "imageId" IN (${image(1)}, ${image(2)})`);
    await h.pg.exec(`UPDATE "Placement" SET status = 'removed', "removedBy" = 'owner'
      WHERE "targetId" IN (${image(1)}, ${image(3)}, ${image(4)}, ${image(
      9
    )}) AND status = 'approved'`);
    await h.pg.exec(`UPDATE "EventTree" SET status = 'line', "fullAt" = NULL WHERE id = 4`);
    await resetTreeFarmPreview({ moderatorId: MOD, dryRun: false, now: NOW, steps: steps() });
    expect(
      await rows(`SELECT "shipDoneAt" IS NOT NULL AS done FROM "EventTree" WHERE id = 1`)
    ).toEqual([{ done: true }]);
  });

  // A ship already running when the switch went off: tree 3 ships and publishes during the first
  // pass, after that pass's read. Only a second pass unpublishes and stamps it.
  it('a tree shipped during a pass is caught by the next pass', async () => {
    let shipped = false;
    await resetTreeFarmPreview({
      moderatorId: MOD,
      dryRun: false,
      now: NOW,
      steps: {
        ...steps(),
        takeDown: async (ids: number[]) => {
          await realSteps.takeDown(ids);
          if (shipped) return;
          shipped = true;
          await h.pg.query(
            `UPDATE "EventTree" SET status = 'shipped', "shippedAt" = $1, "shipDoneAt" = NULL WHERE id = 3`,
            [BEFORE_START]
          );
          await h.pg.query(`UPDATE "Post" SET "publishedAt" = $1 WHERE id = $2`, [
            BEFORE_START,
            post(3),
          ]);
        },
      },
    });
    expect(shipped).toBe(true);
    expect(
      await rows(
        `SELECT p."publishedAt" IS NULL AS unpublished, t."shipDoneAt" IS NOT NULL AS stamped
         FROM "EventTree" t JOIN "Post" p ON p.id = t."postId" WHERE t.id = 3`
      )
    ).toEqual([{ unpublished: true, stamped: true }]);
  });

  // The reset's real takedown, read by the real once-a-day check: the tester gets the day back.
  it("an ornament the reset took off no longer uses its placer's day", async () => {
    // Read per test, not at import: a test that sets the clock must see a start after its own hang.
    const inPreview = new Date(Date.now() + 60 * 60 * 1000);
    const hungToday = async () => {
      const [row] = await h.prisma.$queryRaw<{ hung: boolean }[]>`
        SELECT EXISTS (SELECT 1 FROM "Placement" p WHERE ${hungTodaySql(
          Prisma.sql`${PLACER_ON_TREE_3}`,
          Prisma.sql`${31}`,
          inPreview
        )}) AS hung`;
      return row.hung;
    };
    expect(await hungToday()).toBe(true);
    await resetTreeFarmPreview({ moderatorId: MOD, dryRun: false, now: NOW, steps: steps() });
    expect(await hungToday()).toBe(false);
  });

  // A rung opened before launch is reported for the operator and never written or counted as left.
  it('reports an opened milestone rung without touching it', async () => {
    await h.pg.query(
      `INSERT INTO "Cosmetic" (id, name, source, data, "availableStart") VALUES (1, $1, 'Claim', $2, $3)`,
      [
        TREE_FARM_MILESTONES[0].cosmeticName,
        JSON.stringify({ [TREE_FARM_2026_MILESTONE_KEY]: EVENT }),
        BEFORE_START,
      ]
    );
    const result = await resetTreeFarmPreview({
      moderatorId: MOD,
      dryRun: false,
      now: NOW,
      steps: steps(),
    });
    expect(result.after?.openedRungs).toEqual([TREE_FARM_MILESTONES[0].id]);
    expect(await rows(`SELECT "availableStart" FROM "Cosmetic" WHERE id = 1`)).toEqual([
      { availableStart: BEFORE_START },
    ]);
  });

  // Positive control: a step that leaves its rows behind must fail the run, naming what is left.
  it('throws when ornaments are left on an open tree', async () => {
    await expect(
      resetTreeFarmPreview({
        moderatorId: MOD,
        dryRun: false,
        now: NOW,
        steps: steps({ skipTakeDown: true }),
      })
    ).rejects.toThrow('The preview reset left: ornaments 25, fullTrees 1');
  });

  it('refuses a real run while the line is on, and any run once the event has opened', async () => {
    await expect(
      resetTreeFarmPreview({
        moderatorId: MOD,
        dryRun: false,
        now: NOW,
        steps: steps({ lineOn: true }),
      })
    ).rejects.toThrow('Turn the tree-farm-2026-line switch off');
    for (const dryRun of [true, false])
      await expect(
        resetTreeFarmPreview({ moderatorId: MOD, dryRun, now: START, steps: steps() })
      ).rejects.toThrow('The Tree Farm has opened');
    expect(
      await rows(`SELECT COUNT(*)::int AS n FROM "Post" WHERE "publishedAt" IS NOT NULL`)
    ).toEqual([{ n: 4 }]);
  });
});
