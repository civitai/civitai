import { describe, it, expect, vi, beforeEach } from 'vitest';
import { TRPCError } from '@trpc/server';
import type { NextApiRequest, NextApiResponse } from 'next';

// The handler builds a tRPC caller via publicApiContext2 and calls
// `apiCaller.user.getCreators(req.query)`. Mock publicApiContext2 to return a
// caller whose `user.getCreators` is a vi.fn we control — this drives the
// handler's success + error-classification paths in isolation (mirrors the
// users/index handler test).
const { mockPublicApiContext2, mockGetCreators } = vi.hoisted(() => ({
  mockPublicApiContext2: vi.fn(),
  mockGetCreators: vi.fn(),
}));

vi.mock('~/server/public-api-context', () => ({
  publicApiContext2: mockPublicApiContext2,
}));

// PublicEndpoint is a simple passthrough wrapper in tests.
// 🔴 Spread the ORIGINAL. This handler's catch now delegates to
// `handleEndpointError` (civitai#3845/4 — the hand-rolled envelope it used to
// carry leaked driver text), so replacing the module wholesale with a one-key
// object makes the route call `undefined` and fail for a reason unrelated to
// what this suite tests.
vi.mock('~/server/utils/endpoint-helpers', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  PublicEndpoint: (handler: any) => handler,
}));

// NOTE: isClientAbortError (~/server/utils/errorHandling), getPaginationLinks
// and mapCreatorItem (getEdgeUrl) are kept REAL so the handler's production
// classification + mapping logic runs unmodified.

import handler from '~/pages/api/v1/creators';
import { NsfwLevel } from '~/server/common/enums';
import { getCreatorsHandler } from '~/server/controllers/user.controller';
import { getCreatorsSchema } from '~/server/schema/user.schema';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';

function createMocks({ query = {} }: { query?: Record<string, string | string[]> }) {
  const req = {
    method: 'GET',
    url: '/api/v1/creators',
    headers: { host: 'civitai.com' },
    query,
  } as unknown as NextApiRequest;

  let statusCode = 200;
  let payload: any = undefined;
  let ended = false;

  const headers: Record<string, unknown> = {};

  const res = {
    headersSent: false,
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(body: any) {
      payload = body;
      return res;
    },
    // Required since the route delegates to `handleEndpointError`, which marks a
    // genericized error response `no-store` (civitai#3845/4). Its absence here
    // surfaced as `TypeError: res.setHeader is not a function` in the full suite —
    // a fixture gap, not a production one, but the header IS asserted below so the
    // stub cannot quietly swallow a regression.
    setHeader(key: string, value: unknown) {
      headers[key] = value;
      return res;
    },
    end() {
      ended = true;
      return res;
    },
    _getHeader: (k: string) => headers[k],
    _getStatusCode: () => statusCode,
    _getJSONData: () => payload,
    _ended: () => ended,
  } as unknown as NextApiResponse & {
    _getHeader: (k: string) => unknown;
    _getStatusCode: () => number;
    _getJSONData: () => any;
    _ended: () => boolean;
  };

  return { req, res };
}

describe('/api/v1/creators error-body JSON.parse guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPublicApiContext2.mockResolvedValue({ user: { getCreators: mockGetCreators } });
  });

  it('happy path is unchanged (200) with mapped items + metadata', async () => {
    mockGetCreators.mockResolvedValue({
      items: [{ username: 'alice', _count: { models: 3 } }],
      currentPage: 1,
      totalPages: 1,
    });
    const { req, res } = createMocks({ query: {} });

    await handler(req, res);

    expect(res._getStatusCode()).toBe(200);
    const body = res._getJSONData();
    expect(body.items).toEqual([
      {
        username: 'alice',
        modelCount: 3,
        link: 'http://localhost:3000/api/v1/models?username=alice',
        image: undefined,
      },
    ]);
    expect(body.metadata.currentPage).toBe(1);
  });

  it('search path (?query=): hasMore metadata still emits a nextPage link + valid totals', async () => {
    // The username-search path drops the exact COUNT and returns hasMore-based
    // lower-bound pagination (totalPages = currentPage+1 while more remain). The
    // public response shape must stay intact: items mapped, metadata.totalItems /
    // totalPages present + numeric, and nextPage generated so REST pagination
    // keeps working.
    mockGetCreators.mockResolvedValue({
      items: [{ username: 'bob', _count: { models: 1 } }],
      totalItems: 21, // lower bound (skipped 20 + 1 item + 1 more)
      currentPage: 1,
      pageSize: 20,
      totalPages: 2, // currentPage + 1
      hasMore: true,
    });
    const { req, res } = createMocks({ query: { query: 'bo' } });

    await handler(req, res);

    expect(res._getStatusCode()).toBe(200);
    const body = res._getJSONData();
    expect(body.items[0].username).toBe('bob');
    // contract fields present + numeric
    expect(typeof body.metadata.totalItems).toBe('number');
    expect(typeof body.metadata.totalPages).toBe('number');
    expect(body.metadata.currentPage).toBe(1);
    expect(body.metadata.hasMore).toBe(true);
    // nextPage link is emitted (currentPage < totalPages) so callers can page on.
    expect(body.metadata.nextPage).toContain('page=2');
  });

  it('a TRPCError with a JSON-stringified message is parsed and returned as before (no regression)', async () => {
    // Some errors legitimately carry a JSON-stringified body (zod/validation).
    // The pre-existing success path must keep parsing them.
    const jsonError = new TRPCError({
      code: 'BAD_REQUEST',
      message: JSON.stringify([{ path: ['limit'], message: 'must be a number' }]),
    });
    mockGetCreators.mockRejectedValue(jsonError);
    const { req, res } = createMocks({ query: {} });

    await expect(handler(req, res)).resolves.toBeUndefined();

    expect(res._getStatusCode()).toBe(400);
    expect(res._getJSONData()).toEqual([{ path: ['limit'], message: 'must be a number' }]);
  });

  it('returns a clean 500 (no throw) for a throwDbError-wrapped TRPCError INTERNAL_SERVER_ERROR with a PLAIN-STRING message', async () => {
    // The real prod non-transient shape: a Prisma/app failure becomes a TRPCError
    // INTERNAL_SERVER_ERROR whose `message` is a bare string, NOT JSON. Against the
    // UN-hardened handler `JSON.parse('Database connection lost')` throws a
    // SyntaxError that escapes the catch → raw unhandled Next 500. The point of
    // this test is that no input shape can produce that throw; it still holds.
    //
    // 🔴 The BODY assertion changed with civitai#3845/4. It used to read
    // `toEqual({ message: 'Database connection lost' })` — i.e. it PINNED the
    // driver text reaching an unauthenticated caller. This route now delegates to
    // `handleEndpointError`, which genericizes every 5xx and logs the un-redacted
    // text instead. The generic body is asserted by VALUE (not just "some 500") so
    // a regression that re-widens it fails here as well as in
    // `src/tests/api/rest-envelope-consolidation.test.ts`.
    const dbError = new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Database connection lost',
    });
    mockGetCreators.mockRejectedValue(dbError);
    const { req, res } = createMocks({ query: {} });

    await expect(handler(req, res)).resolves.toBeUndefined();

    expect(res._getStatusCode()).toBe(500);
    expect(res._getJSONData()).toEqual({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'An unexpected error occurred',
      error: 'An unexpected error occurred',
    });
    // `PublicEndpoint` stamps `public, s-maxage=300` on every response before the
    // handler runs, errors included. A genericized error must opt out.
    expect(res._getHeader('Cache-Control')).toBe('no-store, max-age=0');
  });

  it('client abort (499) branch is unchanged — ends without a body', async () => {
    // isClientAbortError (kept real) recognizes the aborted-operation message.
    const abort = new Error('The operation was aborted');
    mockGetCreators.mockRejectedValue(abort);
    const { req, res } = createMocks({ query: {} });

    await expect(handler(req, res)).resolves.toBeUndefined();

    expect(res._getStatusCode()).toBe(499);
    expect(res._ended()).toBe(true);
    expect(res._getJSONData()).toBeUndefined();
  });

  it('a non-TRPCError failure still surfaces as a generic 500', async () => {
    mockGetCreators.mockRejectedValue(new Error('cannot read properties of undefined'));
    const { req, res } = createMocks({ query: {} });

    await expect(handler(req, res)).resolves.toBeUndefined();

    expect(res._getStatusCode()).toBe(500);
    expect(res._getJSONData().message).toBe('An unexpected error occurred');
  });
});

async function get(query: Record<string, string>) {
  const { req, res } = createMocks({ query });
  await handler(req, res);
  return { status: res._getStatusCode(), body: res._getJSONData() };
}

/** Runs the real input schema, controller and service behind the route. */
function useRealHandler() {
  mockGetCreators.mockImplementation(async (query: unknown) =>
    getCreatorsHandler({ input: getCreatorsSchema.parse(query) })
  );
  mockPublicApiContext2.mockResolvedValue({ user: { getCreators: mockGetCreators } });
}

// Deep OFFSET pages are capped at MAX_PAGINATION_OFFSET (10,000 rows). These run the
// real input schema, controller and service; only the database and Redis are faked
// (the shared mocks from src/__tests__/setup.ts).
describe('/api/v1/creators pagination depth cap', () => {
  const CREATOR_ROW = { username: 'alice', _count: { models: 1 }, profilePicture: null };

  beforeEach(() => {
    vi.clearAllMocks();
    dbMock.dbRead.user.findMany.mockClear();
    dbMock.dbRead.user.count.mockClear();
    dbMock.dbRead.user.findMany.mockResolvedValue([CREATOR_ROW] as never);
    // 100,000 creators: 5,000 pages at limit 20, far past the cap.
    dbMock.dbRead.user.count.mockResolvedValue(100_000);
    // A cold count cache whose refresh lock is free, so the count reaches the database.
    redisMock.redis.setNxKeepTtlWithEx.mockResolvedValue(true);
    useRealHandler();
  });

  it('serves the last page under the cap (page 500 at the default limit of 20) and queries it', async () => {
    const { status } = await get({ page: '500' });

    expect(status).toBe(200);
    expect(dbMock.dbRead.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ skip: 9980, take: 20 })
    );
    // Positive control for the "no count" assertion on the rejected page below.
    expect(dbMock.dbRead.user.count).toHaveBeenCalled();
  });

  it('rejects page 501 at the default limit with a 400 and runs no query, count included', async () => {
    const { status, body } = await get({ page: '501' });

    expect(status).toBe(400);
    expect(body).toEqual({
      message:
        'Page 501 is past the maximum pagination depth of 10000 results. ' +
        'With limit=20 the last page you can request is 500. ' +
        'To read the full list, use cursor paging instead: start over with cursor=0 and follow metadata.nextPage.',
    });
    expect(dbMock.dbRead.user.findMany).not.toHaveBeenCalled();
    expect(dbMock.dbRead.user.count).not.toHaveBeenCalled();
  });

  it('moves the cap with a custom limit (limit=30: page 334 served, page 335 rejected)', async () => {
    // 30 does not divide 10,000, so the last page (334, offset 9,990) is not 10,000 / limit.
    const served = await get({ page: '334', limit: '30' });
    expect(served.status).toBe(200);
    expect(dbMock.dbRead.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ skip: 9990, take: 30 })
    );

    dbMock.dbRead.user.findMany.mockClear();
    const rejected = await get({ page: '335', limit: '30' });
    expect(rejected.status).toBe(400);
    expect(rejected.body.message).toContain('With limit=30 the last page you can request is 334.');
    expect(dbMock.dbRead.user.findMany).not.toHaveBeenCalled();
  });

  it('stops nextPage and totalPages at the cap on the counted listing', async () => {
    const before = await get({ page: '499' });
    expect(before.body.metadata.totalPages).toBe(500);
    expect(before.body.metadata.nextPage).toContain('page=500');

    const atCap = await get({ page: '500' });
    expect(atCap.body.metadata.totalItems).toBe(100_000);
    expect(atCap.body.metadata.totalPages).toBe(500);
    expect(atCap.body.metadata.nextPage).toBeUndefined();
    expect(atCap.body.metadata.prevPage).toContain('page=499');
  });

  it('stops nextPage and hasMore at the cap on the username search', async () => {
    // The search path over-fetches one row (take + 1) to learn whether more exist.
    dbMock.dbRead.user.findMany.mockResolvedValue(
      Array.from({ length: 21 }, () => CREATOR_ROW) as never
    );

    const before = await get({ page: '499', query: 'al' });
    expect(before.body.metadata.hasMore).toBe(true);
    expect(before.body.metadata.nextPage).toContain('page=500');

    const atCap = await get({ page: '500', query: 'al' });
    expect(atCap.body.metadata.hasMore).toBe(false);
    expect(atCap.body.metadata.totalPages).toBe(500);
    expect(atCap.body.metadata.nextPage).toBeUndefined();
  });
});

describe('/api/v1/creators cursor paging', () => {
  const picture = (nsfwLevel: NsfwLevel) => ({ url: 'avatar', type: 'image', nsfwLevel });
  // user3 has a PG avatar; everyone else's is rated R.
  const creator = (id: number) => ({
    id,
    username: `user${id}`,
    profilePicture: picture(id === 3 ? NsfwLevel.PG : NsfwLevel.R),
  });

  beforeEach(() => {
    vi.clearAllMocks();
    dbMock.dbRead.user.findMany.mockReset();
    dbMock.dbRead.user.count.mockClear();
    dbMock.dbRead.model.groupBy.mockReset();
    useRealHandler();
  });

  function mockOwners(ids: number[]) {
    // Two reads share groupBy: the page of model owners, then their published model counts.
    dbMock.dbRead.model.groupBy.mockImplementation((async (args: any) =>
      args._count
        ? args.where.userId.in
            .filter((userId: number) => userId !== 5)
            .map((userId: number) => ({ userId, _count: { _all: userId * 10 } }))
        : ids.map((userId) => ({ userId }))) as never);
    dbMock.dbRead.user.findMany.mockImplementation((async (args: any) =>
      args.where.id.in.map(creator)) as never);
  }

  it('starts at cursor=0 and links the next page by cursor', async () => {
    mockOwners([3, 5, 9]);

    const { status, body } = await get({ cursor: '0', limit: '2' });

    expect(status).toBe(200);
    expect(body.items.map((x: any) => x.username)).toEqual(['user3', 'user5']);
    // user5 owns no published model.
    expect(body.items.map((x: any) => x.modelCount)).toEqual([30, undefined]);
    expect(body.metadata).toEqual({
      nextCursor: 5,
      nextPage: 'http://localhost:3000/api/v1/creators?cursor=5&limit=2',
    });
    expect(dbMock.dbRead.model.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: { gt: 0 }, user: { deletedAt: null, username: undefined } },
        orderBy: { userId: 'asc' },
        take: 3,
      })
    );
    expect(dbMock.dbRead.model.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: { in: [3, 5] }, status: 'Published' } })
    );
    expect(dbMock.dbRead.user.count).not.toHaveBeenCalled();
  });

  it('withholds an avatar above PG, from the procedure as well as the route', async () => {
    mockOwners([3, 5]);

    const { body } = await get({ cursor: '0' });
    expect(body.items[0].image).toContain('avatar');
    expect(body.items[1].image).toBeUndefined();

    const { items } = await getCreatorsHandler({ input: { cursor: 0 } });
    expect(items.map((x) => x.profilePicture?.url)).toEqual(['avatar', undefined]);
  });

  it('ends without a nextCursor or nextPage when exactly `limit` creators are left', async () => {
    mockOwners([8, 9]);

    const { body } = await get({ cursor: '5', limit: '2' });

    expect(body.items).toHaveLength(2);
    expect(body.metadata.nextCursor).toBeUndefined();
    expect(body.metadata.nextPage).toBeUndefined();
  });

  it('treats a blank cursor as not sent', async () => {
    dbMock.dbRead.user.findMany.mockResolvedValue([creator(3)] as never);

    const { body } = await get({ cursor: '', page: '3' });

    expect(body.metadata.currentPage).toBe(3);
    expect(dbMock.dbRead.model.groupBy).not.toHaveBeenCalled();
  });

  it('keeps the username filter, and ignores page even past the cap', async () => {
    mockOwners([3, 5, 9]);

    const { status, body } = await get({ cursor: '1', page: '501', limit: '2', query: 'us' });

    expect(status).toBe(200);
    expect(body.metadata.nextPage).toContain('cursor=5');
    expect(body.metadata.nextPage).toContain('query=us');
    expect(dbMock.dbRead.model.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: { gt: 1 }, user: { deletedAt: null, username: { contains: 'us' } } },
      })
    );
  });
});
