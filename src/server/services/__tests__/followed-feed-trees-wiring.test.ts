import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as PromClient from '~/server/prom/client';
import type * as DbHelpers from '~/server/db/db-helpers';
import type * as RedisCaches from '~/server/redis/caches';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { constants } from '~/server/common/constants';

/**
 * Shipped Tree Farm trees are kept out of the Followed image and post feeds by decision (every tree
 * is a CivitaiOfficial post and they flooded that account's followers). followed-feed.pglite.test.ts
 * proves the clause; this proves both feeds still send it. Removing either call site fails here.
 */

const OFFICIAL = constants.system.officialUserId;
const TREE_CLAUSE = {
  image: /NOT EXISTS \(SELECT 1 FROM "EventTree" et WHERE et\."imageId" = i\.id\)/,
  post: /NOT EXISTS \(SELECT 1 FROM "EventTree" et WHERE et\."postId" = p\.id\)/,
};
const ANY_TREE_CLAUSE = /FROM "EventTree" et/;

const { queryWithTimeoutMock, follows } = vi.hoisted(() => ({
  queryWithTimeoutMock: vi.fn(),
  follows: { ids: [] as number[] },
}));

vi.mock('~/server/prom/client', async (importOriginal) => {
  const actual = await importOriginal<typeof PromClient>();
  return { ...actual, registerCounter: () => ({ inc: vi.fn() }) };
});
vi.mock('~/server/db/db-helpers', async (importOriginal) => {
  const actual = await importOriginal<typeof DbHelpers>();
  return { ...actual, queryWithTimeout: queryWithTimeoutMock };
});
vi.mock('~/server/redis/caches', async (importOriginal) => {
  const actual = await importOriginal<typeof RedisCaches>();
  return { ...actual, getUserFollows: vi.fn(async () => follows.ids) };
});
vi.mock('~/server/clickhouse/client', () => ({ clickhouse: {} }));

import { getAllImages } from '../image.service';
import { getPostsInfinite } from '../post.service';

const squash = (sql: string) => sql.replace(/\s+/g, ' ');
const user = { id: 1, isModerator: false };

async function followedImagesSql() {
  await getAllImages({
    limit: 50,
    period: 'AllTime',
    periodMode: 'published',
    sort: 'Newest',
    browsingLevel: 31,
    include: [],
    followed: true,
    user,
  } as unknown as Parameters<typeof getAllImages>[0]).catch(() => undefined);
  expect(
    queryWithTimeoutMock,
    'the image feed no longer reaches queryWithTimeout'
  ).toHaveBeenCalled();
  return squash((queryWithTimeoutMock.mock.calls[0][2] as { text: string }).text);
}

async function followedPostsSql() {
  await getPostsInfinite({
    limit: 50,
    period: 'AllTime',
    periodMode: 'published',
    sort: 'Newest',
    browsingLevel: 31,
    include: [],
    followed: true,
    user,
  } as unknown as Parameters<typeof getPostsInfinite>[0]).catch(() => undefined);
  const queryRaw = dbMock.dbRead.$queryRaw;
  expect(queryRaw, 'the post feed no longer reaches dbRead.$queryRaw').toHaveBeenCalled();
  return squash((queryRaw.mock.calls[0][0] as { sql: string }).sql);
}

beforeEach(() => {
  vi.clearAllMocks();
  queryWithTimeoutMock.mockRejectedValue(new Error('stop here'));
  dbMock.dbRead.$queryRaw.mockRejectedValue(new Error('stop here'));
  dbMock.dbRead.user.findUnique.mockImplementation(async () => ({
    engagingUsers: follows.ids.map((id) => ({ targetUser: { id } })),
  }));
});

describe.each([
  ['image', followedImagesSql],
  ['post', followedPostsSql],
] as const)('Followed %s feed keeps shipped trees out', (feed, followedSql) => {
  it('sends the tree clause for a viewer who follows CivitaiOfficial', async () => {
    follows.ids = [7, OFFICIAL];
    expect(await followedSql()).toMatch(TREE_CLAUSE[feed]);
  });

  it('leaves the query unchanged for a viewer who does not', async () => {
    follows.ids = [7];
    expect(await followedSql()).not.toMatch(ANY_TREE_CLAUSE);
  });
});
