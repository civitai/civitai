import { readFileSync } from 'fs';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { constants } from '~/server/common/constants';
import { publishTree, repairShipped, shipDueTrees } from '~/server/events/tree-farm/line.service';
import { TREE_FARM_2026_EVENT as EVENT } from '~/shared/constants/treefarm2026.constants';

/**
 * The repair against trees it cannot publish yet or ever, with the real publish guards on "Post". A
 * deleted post has nothing to publish, so its tree settles; a taken-down post, or one whose delete is
 * queued, stays unsettled and publishes once that is lifted. None of them stops the repair of the
 * trees behind it. Ids invented.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const migration = (name: string) =>
  readFileSync(
    path.resolve(
      __dirname,
      `../../../../../packages/civitai-db-schema/prisma/migrations/${name}/migration.sql`
    ),
    'utf8'
  );

const SCHEMA = `
  CREATE TYPE "CollectionItemStatus" AS ENUM ('ACCEPTED', 'REVIEW', 'REJECTED');
  CREATE TABLE "EventTree" (
    id int PRIMARY KEY, event text NOT NULL, status text NOT NULL, "imageId" int, "postId" int,
    "shippedAt" timestamp(3), "shipDoneAt" timestamp(3), "failReason" text, "fullAt" timestamp(3),
    "sponsorId" int, slot int
  );
  CREATE TABLE "Post" (id int PRIMARY KEY, "userId" int NOT NULL, "publishedAt" timestamp(3), metadata jsonb);
  CREATE TABLE "JobQueue" ("entityType" text NOT NULL, "entityId" int NOT NULL, type text NOT NULL);
  CREATE TABLE "Placement" (
    id serial PRIMARY KEY, surface text, "targetType" text, "targetId" int, status text
  );
  CREATE TABLE "CollectionItem" (
    id serial PRIMARY KEY, "collectionId" int NOT NULL, "imageId" int, "addedById" int,
    status "CollectionItemStatus" NOT NULL
  );
`;

const COLLECTION = 77;
// More than one repair batch (10) of stuck trees, all shipped before the normal one.
const STUCK = Array.from({ length: 11 }, (_, i) => i + 1);
const NORMAL = 12;
// Post ids apart from tree ids, so a query keyed on the wrong one finds nothing.
const post = (treeId: number) => treeId + 100;
const STUCK_POSTS = STUCK.map(post);

let h: Awaited<ReturnType<typeof startPglitePrisma>>;
beforeAll(async () => {
  h = await startPglitePrisma(SCHEMA);
  await h.pg.exec(migration('20271126120000_post_pending_delete_publish_guard'));
  await h.pg.exec(migration('20280126120000_post_takedown_publish_guard'));
});
afterAll(async () => {
  await h?.stop();
});

beforeEach(async () => {
  const w = dbMock.dbWrite;
  // The repair's own statements on "EventTree" reach Postgres. The side effects a publish runs after
  // it (story sparks, counts) read tables this schema leaves out, and a failed statement drops the
  // harness's only connection, so they get empty results.
  for (const m of ['$queryRaw', '$executeRaw'] as const)
    w[m].mockImplementation(((strings: readonly string[], ...values: never[]) =>
      strings.join('').includes('"EventTree"')
        ? (h.prisma[m] as (...a: unknown[]) => unknown)(strings, ...values)
        : Promise.resolve(m === '$queryRaw' ? [] : 0)) as never);
  w.$transaction.mockImplementation(((fn: never, opts: never) =>
    h.prisma.$transaction(fn, opts)) as never);
  // The image gate reads on the pool while the publish transaction holds this harness's only
  // connection, so it would wait forever; every image here passes it.
  w.image.findFirst.mockImplementation((async ({ where }: { where: { id: number } }) => ({
    id: where.id,
  })) as never);
  redisMock.redis.get.mockImplementation((async (key: string) =>
    key === `${EVENT}:line:fresh-trees` ? String(COLLECTION) : null) as never);
  // afterPostPublish's read of the post's images; none here, so it queues no reindex.
  w.image.findMany.mockResolvedValue([] as never);

  await h.pg.exec(`TRUNCATE "EventTree", "Post", "CollectionItem", "JobQueue", "Placement"`);
  for (const id of [...STUCK, NORMAL]) {
    await h.pg.query(`INSERT INTO "Post" (id, "userId", metadata) VALUES ($1, 1, '{}')`, [
      post(id),
    ]);
    // Oldest first: every stuck tree shipped before the normal one.
    await h.pg.query(
      `INSERT INTO "EventTree" (id, event, status, "imageId", "postId", "shippedAt")
       VALUES ($1, $2, 'shipped', $1, $3, now() - make_interval(mins => 60 - $1))`,
      [id, EVENT, post(id)]
    );
  }
});

const tree = async (id: number) =>
  (
    await h.pg.query<{
      status: string;
      stamped: boolean;
      published: boolean;
      collected: boolean;
      kept: boolean | null;
    }>(
      `SELECT t.status, t."shipDoneAt" IS NOT NULL AS stamped, p."publishedAt" IS NOT NULL AS published,
         EXISTS (SELECT 1 FROM "CollectionItem" c WHERE c."imageId" = t."imageId") AS collected,
         p.metadata ?| ARRAY['unpublishedReason', 'takedown'] AS kept
       FROM "EventTree" t LEFT JOIN "Post" p ON p.id = t."postId" WHERE t.id = $1`,
      [id]
    )
  ).rows[0];

const done = { status: 'shipped', stamped: true, published: true, collected: true, kept: false };
const held = { status: 'shipped', stamped: false, published: false, collected: false, kept: true };
const expectAll = async (ids: number[], state: Record<string, unknown>) => {
  for (const id of ids) expect({ id, ...(await tree(id)) }).toEqual({ id, ...state });
};

describe('repairShipped and a tree it cannot publish', () => {
  it('holds trees whose post has a queued delete, without holding up the tree behind them', async () => {
    // Hidden by a moderator before the delete queued, so the post keeps that reason, not the delete's.
    await h.pg.query(
      `UPDATE "Post" SET metadata = '{"unpublishedReason":"other"}' WHERE id = ANY($1)`,
      [STUCK_POSTS]
    );
    await h.pg.query(
      `INSERT INTO "JobQueue" SELECT 'Post', id, 'PendingDelete' FROM unnest($1::int[]) id`,
      [STUCK_POSTS]
    );

    // Shipped while its delete was queued: the publish is refused and nothing is stamped.
    await expect(publishTree(STUCK[0])).rejects.toThrow('has a queued delete');
    await repairShipped();

    expect(await tree(NORMAL)).toEqual(done);
    await expectAll(STUCK, held);
  });

  it('holds trees whose post a released delete keeps hidden, without holding up the tree behind them, until the hide is lifted', async () => {
    // Released with the hide kept (liftKeptHides): the queue row is gone and the delete's stamp stays.
    await h.pg.query(
      `UPDATE "Post" SET metadata = '{"unpublishedReason":"pending-delete"}' WHERE id = ANY($1)`,
      [STUCK_POSTS]
    );

    await expect(publishTree(STUCK[0])).rejects.toThrow('is held for a delete');
    await repairShipped();

    expect(await tree(NORMAL)).toEqual(done);
    await expectAll(STUCK, held);

    // The hide lifted on the first six: only those publish.
    const [lifted, keptHidden] = [STUCK.slice(0, 6), STUCK.slice(6)];
    await h.pg.query(`UPDATE "Post" SET metadata = '{}' WHERE id = ANY($1)`, [lifted.map(post)]);
    await repairShipped();
    await repairShipped();

    await expectAll(lifted, done);
    await expectAll(keptHidden, held);
  });

  it('settles more than a batch of trees whose post is gone, so the next run repairs the tree behind them', async () => {
    // Deleted posts, and (the first three) no post at all.
    await h.pg.query(`DELETE FROM "Post" WHERE id = ANY($1)`, [STUCK_POSTS]);
    await h.pg.query(`UPDATE "EventTree" SET "postId" = NULL WHERE id <= 3`);
    // A post's delete takes its images: the gate fails them. Settled as gone, not failed, so a sponsor
    // who deleted their own post gets no plant refund.
    dbMock.dbWrite.image.findFirst.mockImplementation((async ({
      where,
    }: {
      where: { id: number };
    }) => (STUCK.includes(where.id) ? null : { id: where.id })) as never);

    // A run reads 10: the first settles the 10 oldest, the second the 11th and the normal tree.
    await repairShipped();
    await repairShipped();

    expect(await tree(NORMAL)).toEqual(done);
    await expectAll(STUCK, {
      status: 'shipped',
      stamped: true,
      published: false,
      collected: false,
      kept: null,
    });
  });

  // A publish-time gate refusal feeds the gateFailures alert's window, after its transaction commits.
  it('counts a tree the gate refuses at publish toward the gate alert', async () => {
    await h.pg.query(`UPDATE "Post" SET "userId" = $1 WHERE id = $2`, [
      constants.system.officialUserId,
      post(NORMAL),
    ]);
    dbMock.dbWrite.image.findFirst.mockResolvedValue(null as never);

    expect(await publishTree(NORMAL)).toBe(false);

    expect((await tree(NORMAL)).status).toBe('failed');
    expect(redisMock.redis.zAdd).toHaveBeenCalledWith(`${EVENT}:line:gate-failures`, {
      score: expect.any(Number),
      value: String(NORMAL),
    });
  });

  it('counts a tree the gate refuses at ship toward the gate alert', async () => {
    const LINE = 50;
    await h.pg.query(
      `INSERT INTO "EventTree" (id, event, status, "imageId", "postId") VALUES ($1, $2, 'line', $1, $3)`,
      [LINE, EVENT, post(LINE)]
    );
    await h.pg.query(
      `INSERT INTO "Placement" (surface, "targetType", "targetId", status) VALUES ('sticker', 'image', $1, 'approved')`,
      [LINE]
    );
    dbMock.dbWrite.image.findFirst.mockResolvedValue(null as never);

    await shipDueTrees({ endOfEvent: true });

    expect((await tree(LINE)).status).toBe('failed');
    expect(redisMock.redis.zAdd).toHaveBeenCalledWith(`${EVENT}:line:gate-failures`, {
      score: expect.any(Number),
      value: String(LINE),
    });
  });

  it('holds taken-down trees, without holding up the tree behind them, and publishes them once the takedown is lifted', async () => {
    await h.pg.query(
      `UPDATE "Post" SET metadata = '{"takedown":{"manual":{"kind":"other"}}}' WHERE id = ANY($1)`,
      [STUCK_POSTS]
    );

    // Shipped while its draft was taken down: the publish is refused and nothing is stamped.
    await expect(publishTree(STUCK[0])).rejects.toThrow('is taken down');
    await repairShipped();

    expect(await tree(NORMAL)).toEqual(done);
    await expectAll(STUCK, held);

    // Lifting a takedown leaves only the note for the post's owner.
    await h.pg.query(
      `UPDATE "Post" SET metadata = '{"takedownClearedAt":"2026-12-15"}' WHERE id = ANY($1)`,
      [STUCK_POSTS]
    );
    await repairShipped();
    await repairShipped();

    await expectAll(STUCK, done);
  });
});
