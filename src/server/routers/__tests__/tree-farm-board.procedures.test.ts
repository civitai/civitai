import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import type * as FliptClient from '~/server/flipt/client';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { ApiKeyType } from '~/shared/utils/prisma/enums';
import {
  TREE_FARM_2026_PREVIEW_FROM,
  TREE_FARM_2026_STARTS_AT,
} from '~/shared/constants/treefarm2026.constants';

/**
 * The event-access gates in front of the Tree Farm board procedures, through a tRPC caller. Flipt
 * is the boundary: `testers` are the users the flag is on for, `isPublic` is its base.
 */

const flipt = vi.hoisted(() => ({ testers: new Set<string>(), isPublic: false }));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: async (_flag: string, entityId: string) => flipt.isPublic || flipt.testers.has(entityId),
  ensureFliptInitialized: async () => undefined,
  getFliptClientSync: () => ({ evaluateBoolean: () => ({ enabled: flipt.isPublic }) }),
}));
// getLine reads the ornament-scale KeyValue row through Kysely; no row means the compiled sizes.
vi.mock('~/server/db/kyselyDb.lazy', async () => {
  const { pgliteKysely } = await import('~/__tests__/pglite-kysely');
  const kyselyRead = pgliteKysely(() => ({ query: async () => ({ rows: [] }) } as never));
  return { loadKyselyDb: async () => ({ kyselyRead, kyselyWrite: kyselyRead }) };
});

const { createCallerFactory, router } = await import('~/server/trpc');
const { assertLiveReadable, treeFarmBoardProcedures } = await import(
  '~/server/routers/tree-farm-board.procedures'
);
const { treeFarmRouter } = await import('~/server/routers/tree-farm.router');
const createCaller = createCallerFactory(router(treeFarmBoardProcedures));

const TESTER = 7;
const OUTSIDER = 8;
const IN_PREVIEW = new Date(TREE_FARM_2026_PREVIEW_FROM.getTime() + 24 * 60 * 60 * 1000);
const AFTER_START = new Date(TREE_FARM_2026_STARTS_AT.getTime() + 60 * 60 * 1000);

const ctxFor = (userId?: number) => {
  const cache: { skip?: boolean } = {};
  const ctx = {
    user: userId
      ? { id: userId, onboarding: 15, emailVerified: new Date('2026-01-01T00:00:00Z'), meta: {} }
      : undefined,
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    features: { trpcFlagGuardPerRequest: true },
    track: {},
    ip: '127.0.0.1',
    cache,
    req: undefined,
    res: undefined,
  };
  return { caller: createCaller(ctx as never), cache, ctx };
};

beforeEach(() => {
  flipt.testers = new Set([String(TESTER)]);
  flipt.isPublic = false;
  dbMock.dbRead.$queryRaw.mockResolvedValue([] as never);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(IN_PREVIEW);
});
afterEach(() => {
  vi.useRealTimers();
});

type Caller = ReturnType<typeof ctxFor>['caller'];
const READS: [string, (caller: Caller) => Promise<unknown>][] = [
  ['getLeaderboard', (c) => c.getLeaderboard({ board: 'ornaments' })],
  ['getGoal', (c) => c.getGoal()],
  ['getMyRanks', (c) => c.getMyRanks()],
  ['getMyMilestones', (c) => c.getMyMilestones()],
  ['getStarters', (c) => c.getStarters()],
];

describe('reads', () => {
  it.each(READS)('%s is not found for a viewer the event is closed to', async (_name, read) => {
    await expect(read(ctxFor(OUTSIDER).caller)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('is not found for a signed-out viewer before the event opens', async () => {
    await expect(ctxFor().caller.getStarters()).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  // A tester's preview answer must not be served from the edge to signed-out viewers.
  it('answers a tester in preview, and keeps that answer out of the edge cache', async () => {
    const { caller, cache } = ctxFor(TESTER);
    await expect(caller.getStarters()).resolves.toEqual([]);
    expect(cache.skip).toBe(true);
  });

  it("keeps a tester's preview answer to getShipped out of the edge cache", async () => {
    const { ctx, cache } = ctxFor(TESTER);
    const caller = createCallerFactory(treeFarmRouter)(ctx as never);
    await expect(caller.getShipped()).resolves.toEqual({ collectionId: null });
    expect(cache.skip).toBe(true);
  });

  // A live viewer re-reads it on the first ship's push: the edge copy would still say null.
  it.each([
    ['signed out', undefined, undefined],
    ['signed in', OUTSIDER, true],
  ])('getShipped is edge-cached only signed out: %s', async (_label, userId, skip) => {
    flipt.isPublic = true;
    vi.setSystemTime(AFTER_START);
    const { ctx, cache } = ctxFor(userId);
    const caller = createCallerFactory(treeFarmRouter)(ctx as never);
    await expect(caller.getShipped()).resolves.toEqual({ collectionId: null });
    expect(cache.skip).toBe(skip);
  });

  // The home bar polls getGoal for every signed-in viewer; only a live page's re-read skips the edge.
  // Inputs are what the client sends: authedCacheBypassLink spreads every input, undefined too, into
  // an object and adds `authed: true` when signed in, so the home bar's call is never undefined
  // (both non-live payloads were a 400 in 5.1.628).
  it.each([
    ['signed out, not live', undefined, {}, undefined],
    ['signed in, not live', OUTSIDER, { authed: true }, undefined],
    ['signed in, live', OUTSIDER, { live: true, authed: true }, true],
  ])('edge-caches getGoal unless signed in and live: %s', async (_label, userId, input, skip) => {
    flipt.isPublic = true;
    vi.setSystemTime(AFTER_START);
    const { get, setNxKeepTtlWithEx } = redisMock.redis;
    const [getImpl, lockImpl] = [
      get.getMockImplementation(),
      setNxKeepTtlWithEx.getMockImplementation(),
    ];
    // A board-built goal, so the answer is not degraded (a degraded one always skips the edge).
    get.mockResolvedValue(JSON.stringify({ treesShipped: 3, updatedAt: '' }) as never);
    setNxKeepTtlWithEx.mockResolvedValue(true as never);
    try {
      const { caller, cache } = ctxFor(userId);
      await caller.getGoal(input as never);
      expect(cache.skip).toBe(skip);
    } finally {
      get.mockImplementation(getImpl as never);
      setNxKeepTtlWithEx.mockImplementation(lockImpl as never);
    }
  });

  it('edge-caches once the event is open to everyone', async () => {
    flipt.isPublic = true;
    vi.setSystemTime(AFTER_START);
    const { caller, cache } = ctxFor(TESTER);
    await expect(caller.getStarters()).resolves.toEqual([]);
    expect(cache.skip).toBeUndefined();
  });
});

describe('the live reads edge cache (getLine, getGoal, getShipped)', () => {
  const ctxWith = (user?: Record<string, unknown>) => {
    const cache: { skip?: boolean } = {};
    const ctx = {
      user: user && {
        onboarding: 15,
        emailVerified: new Date('2026-01-01T00:00:00Z'),
        meta: {},
        ...user,
      },
      cache,
    };
    return { ctx, cache };
  };
  beforeEach(() => {
    flipt.isPublic = true;
    vi.setSystemTime(AFTER_START);
  });

  it('is edge-cached signed out', async () => {
    const { ctx, cache } = ctxWith();
    await expect(assertLiveReadable(ctx as never)).resolves.toEqual({ isModerator: false });
    expect(cache.skip).toBeUndefined();
  });

  // The edge keys only on the URL: a session lifts the browsing-level clamp, and a moderator gets
  // the line health.
  it.each([
    ['a member', { id: OUTSIDER }, false],
    ['a moderator', { id: OUTSIDER, isModerator: true }, true],
  ])('keeps the answer to %s out of the edge cache', async (_label, user, isModerator) => {
    const { ctx, cache } = ctxWith(user);
    await expect(assertLiveReadable(ctx as never)).resolves.toEqual({ isModerator });
    expect(cache.skip).toBe(true);
  });
});

// treeFarm2026Profile is the profile tree's rollout: without it a profile shows no tree and nobody
// can turn theirs on.
describe('the profile tree behind treeFarm2026Profile', () => {
  const profileCaller = (treeFarm2026Profile: boolean) => {
    const { ctx } = ctxFor(TESTER);
    return createCallerFactory(treeFarmRouter)({
      ...ctx,
      features: { ...ctx.features, treeFarm2026Profile },
    } as never);
  };
  beforeEach(() => {
    dbMock.dbRead.$queryRaw.mockClear();
    dbMock.dbWrite.userProfile.updateMany.mockClear();
    dbMock.dbWrite.userProfile.upsert.mockResolvedValue({ profileSectionsSettings: [] } as never);
    dbMock.dbWrite.userProfile.updateMany.mockResolvedValue({ count: 1 } as never);
  });

  it.each([
    [false, 0],
    [true, 1],
  ])('getProfileTree reads the tree only with the flag (%s)', async (flag, reads) => {
    await expect(
      profileCaller(flag).getProfileTree({ userId: OUTSIDER, browsingLevel: 1 })
    ).resolves.toBeNull();
    const treeReads = dbMock.dbRead.$queryRaw.mock.calls.filter((call) =>
      JSON.stringify(call).includes('profileSectionsSettings')
    );
    expect(treeReads).toHaveLength(reads);
  });

  it('refuses setProfileTree on without the flag, and writes nothing', async () => {
    await expect(profileCaller(false).setProfileTree({ on: true })).rejects.toThrow(
      'Not available yet'
    );
    expect(dbMock.dbWrite.userProfile.updateMany).not.toHaveBeenCalled();
  });

  it('turns the section on with the flag', async () => {
    await expect(profileCaller(true).setProfileTree({ on: true })).resolves.toEqual({ on: true });
    expect(dbMock.dbWrite.userProfile.updateMany).toHaveBeenCalledTimes(1);
  });
});

describe('claimStarter', () => {
  it('refuses a user who cannot play, before touching the database', async () => {
    await expect(ctxFor(OUTSIDER).caller.claimStarter({ cosmeticId: 1 })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(dbMock.dbWrite.$transaction).not.toHaveBeenCalled();
  });

  // The control for the refusal above: the same call from a player reaches the claim's transaction.
  it('lets a player through to the claim', async () => {
    dbMock.dbWrite.$transaction.mockRejectedValueOnce(new Error('reached the claim') as never);
    await expect(ctxFor(TESTER).caller.claimStarter({ cosmeticId: 1 })).rejects.toThrow(
      'reached the claim'
    );
  });

  // The event strip caches the count for 5 min: a new player's cached 0 must not outlive the claim.
  it("rewrites the strip's ready count once the claim commits", async () => {
    dbMock.dbWrite.$transaction.mockResolvedValueOnce(undefined as never);
    dbMock.dbWrite.$queryRaw.mockResolvedValue([
      { cosmeticId: 1, name: 'x', data: null, starter: true, readyAt: null },
    ] as never);
    await ctxFor(TESTER).caller.claimStarter({ cosmeticId: 1 });
    expect(redisMock.redis.packed.set).toHaveBeenCalledWith(
      `packed:caches:tree-farm-ready-count:${TESTER}`,
      expect.objectContaining({ data: { ready: 1, nextReadyAt: null } }),
      expect.anything(),
      expect.anything()
    );
  });
});

/**
 * Every moderator is in the preview's audience, but only on a session or a full-access personal
 * key (eventViewerOf). A moderator on a scoped or OAuth token reads as a plain user, here one who is
 * not a tester. Removing eventViewerOf from these gates lets the token in again.
 */
describe('a moderator on a scoped token', () => {
  const MODERATOR = 9;
  const scopedKey = {
    apiKeyId: 9,
    apiKeyType: ApiKeyType.User,
    subject: { type: 'apiKey', id: 9 },
    tokenScope: TokenScope.MediaRead,
  };
  const oauth = { subject: { type: 'oauth', id: 'client' }, tokenScope: TokenScope.MediaRead };
  const moderatorCtx = (credential: Record<string, unknown>) => ({
    user: {
      id: MODERATOR,
      isModerator: true,
      onboarding: 15,
      emailVerified: new Date('2026-01-01T00:00:00Z'),
      meta: {},
    },
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    apiKeyId: null,
    features: { trpcFlagGuardPerRequest: true },
    track: {},
    ip: '127.0.0.1',
    cache: {},
    req: undefined,
    res: undefined,
    ...credential,
  });
  const boards = (credential: Record<string, unknown>) =>
    createCaller(moderatorCtx(credential) as never);
  const line = (credential: Record<string, unknown>) =>
    createCallerFactory(treeFarmRouter)(moderatorCtx(credential) as never);

  it('reads the preview on a session', async () => {
    await expect(boards({}).getStarters()).resolves.toEqual([]);
    // No Fresh Trees collection in the mocked db.
    await expect(line({}).getShipped()).resolves.toEqual({ collectionId: null });
  });

  // A moderator who is also a tester reads the line on any token, but the line health is
  // moderator-only: null (asked, no heartbeat stored) on a session, undefined (never asked) on a token.
  it.each([
    ['a session', {}, null],
    ['a scoped key', scopedKey, undefined],
    ['an OAuth token', oauth, undefined],
  ])('gets the line health only on a session (%s)', async (_label, credential, health) => {
    const ctx = moderatorCtx(credential);
    const caller = createCallerFactory(treeFarmRouter)({
      ...ctx,
      user: { ...ctx.user, id: TESTER },
    } as never);
    const result = await caller.getLine({ browsingLevel: 1 });
    expect(result).toHaveProperty('health', health);
  });

  it.each([
    ['a scoped key', scopedKey],
    ['an OAuth token', oauth],
  ])('is not found on %s', async (_label, credential) => {
    await expect(boards(credential).getStarters()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(line(credential).getShipped()).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  // Full scope, so only the event gate can refuse it.
  it('cannot claim a starter on an OAuth token', async () => {
    dbMock.dbWrite.$transaction.mockClear();
    await expect(
      boards({ ...oauth, tokenScope: TokenScope.Full }).claimStarter({ cosmeticId: 1 })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(dbMock.dbWrite.$transaction).not.toHaveBeenCalled();
  });
});

describe('the top-10 boards and the roster', () => {
  // By product ruling, the top-10 boards and the roster show rows only to a viewer who opted in, so
  // one URL answers differently per viewer. Do not add edgeCacheIt back to either.
  it('are not edge-cached, since their rows depend on the viewer', () => {
    const src = readFileSync(new URL('../tree-farm-board.procedures.ts', import.meta.url), 'utf8');
    const block = (name: string, next: string) => {
      const [from, to] = [src.indexOf(`  ${name}:`), src.indexOf(`  ${next}:`)];
      expect({ name, found: from >= 0 && to > from }).toEqual({ name, found: true });
      return src.slice(from, to);
    };
    expect(block('getGoal', 'getMyMilestones')).toContain('edgeCacheIt');
    expect(block('getLeaderboard', 'getRoster')).not.toContain('edgeCacheIt');
    expect(block('getRoster', 'getMyRosterOptIn')).not.toContain('edgeCacheIt');
  });
});
