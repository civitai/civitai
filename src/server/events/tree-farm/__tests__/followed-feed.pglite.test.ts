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

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TABLE "Image" (id int PRIMARY KEY, "userId" int NOT NULL);
    CREATE TABLE "EventTree" (id int PRIMARY KEY, "imageId" int UNIQUE);
  `);
  // 1: a shipped tree; 2: another CivitaiOfficial image; 3: a followed creator's image;
  // tree 2 is still generating and has no image yet.
  await h.prisma.$executeRaw`
    INSERT INTO "Image" (id, "userId") VALUES (1, ${OFFICIAL}), (2, ${OFFICIAL}), (3, ${CREATOR})`;
  await h.prisma.$executeRaw`INSERT INTO "EventTree" (id, "imageId") VALUES (1, 1), (2, NULL)`;
});

afterAll(() => h?.stop());

async function followedFeed(follows: number[]) {
  const AND = [Prisma.sql`i."userId" IN (${Prisma.join(follows)})`];
  const withoutTrees = followedFeedTreeExclusion(follows);
  if (withoutTrees) AND.push(withoutTrees);
  const rows = await h.prisma.$queryRaw<{ id: number }[]>`
    SELECT i.id FROM "Image" i WHERE ${Prisma.join(AND, ' AND ')} ORDER BY i.id`;
  return rows.map((r) => r.id);
}

describe('Followed feed and shipped trees', () => {
  it('drops shipped trees but keeps the rest of CivitaiOfficial and other follows', async () => {
    expect(await followedFeed([OFFICIAL, CREATOR])).toEqual([2, 3]);
  });

  it('adds nothing to the query for a viewer who does not follow CivitaiOfficial', async () => {
    expect(followedFeedTreeExclusion([CREATOR])).toBeUndefined();
    expect(await followedFeed([CREATOR])).toEqual([3]);
  });
});
