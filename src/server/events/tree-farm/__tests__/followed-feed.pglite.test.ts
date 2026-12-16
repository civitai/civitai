import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { constants } from '~/server/common/constants';
import { followedFeedTreeExclusion } from '~/server/events/tree-farm/followed-feed';

/**
 * Shipped trees are kept out of the Followed feed by decision, not by accident: every tree is a
 * CivitaiOfficial post and they flooded that account's followers. Only the Followed feed: trees stay
 * on the images feed, Fresh Trees and the event page. Ids invented.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const OFFICIAL = constants.system.officialUserId;
const CREATOR = 7;
const SPONSOR = 8;

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TABLE "Image" (id int PRIMARY KEY, "userId" int NOT NULL);
    CREATE TABLE "Post" (id int PRIMARY KEY, "userId" int NOT NULL);
    CREATE TABLE "EventTree" (id int PRIMARY KEY, "postId" int, "imageId" int UNIQUE);
  `);
  // Image and post 1: a shipped tree; 2: other CivitaiOfficial content; 3: a followed creator's.
  // 4: a shipped private tree, whose post and image moved to its sponsor.
  // Tree 2 is still generating and has no post or image yet.
  for (const table of ['Image', 'Post'])
    await h.prisma.$executeRawUnsafe(
      `INSERT INTO "${table}" (id, "userId") VALUES (1, $1), (2, $1), (3, $2), (4, $3)`,
      OFFICIAL,
      CREATOR,
      SPONSOR
    );
  await h.prisma.$executeRaw`
    INSERT INTO "EventTree" (id, "postId", "imageId") VALUES (1, 1, 1), (2, NULL, NULL), (3, 4, 4)`;
});

afterAll(() => h?.stop());

async function followedFeed(feed: 'image' | 'post', follows: number[]) {
  const [table, alias] = feed === 'image' ? ['"Image"', 'i'] : ['"Post"', 'p'];
  const AND = [Prisma.sql`${Prisma.raw(alias)}."userId" IN (${Prisma.join(follows)})`];
  const withoutTrees = followedFeedTreeExclusion(follows, feed);
  if (withoutTrees) AND.push(withoutTrees);
  const rows = await h.prisma.$queryRaw<{ id: number }[]>`
    SELECT ${Prisma.raw(alias)}.id FROM ${Prisma.raw(table)} ${Prisma.raw(alias)}
    WHERE ${Prisma.join(AND, ' AND ')} ORDER BY id`;
  return rows.map((r) => r.id);
}

describe.each(['image', 'post'] as const)('Followed %s feed and shipped trees', (feed) => {
  it('drops shipped trees but keeps the rest of CivitaiOfficial and other follows', async () => {
    expect(await followedFeed(feed, [OFFICIAL, CREATOR])).toEqual([2, 3]);
  });

  it('adds nothing to the query for a viewer who does not follow CivitaiOfficial', async () => {
    expect(followedFeedTreeExclusion([CREATOR], feed)).toBeUndefined();
    expect(await followedFeed(feed, [CREATOR])).toEqual([3]);
  });

  // Product decision: a shipped private tree reaches its sponsor's followers. Only CivitaiOfficial
  // trees are dropped; do not widen the exclusion to every EventTree.
  it("keeps a shipped private tree in its sponsor's followers' feed", async () => {
    expect(await followedFeed(feed, [OFFICIAL, SPONSOR])).toEqual([2, 4]);
  });
});
