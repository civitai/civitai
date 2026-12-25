import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import * as devalue from 'devalue';
import { unpack } from 'msgpackr';
import superjson from 'superjson';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { REDIS_KEYS } from '~/server/redis/client';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * The feed-go ports of two signed-in public reads (apps/feed-go, DESIGN.md §43), `entityCollaborator.get`
 * and `auction.getAll`, are held to the fixtures in apps/feed-go/testdata/golden/entity-collaborators and
 * .../auctions. gen-signed-in-reads.mjs writes them from TRANSCRIPTIONS (listPostCollaborators' compiled
 * statement, getEntityCollaborators' `[]` cases, fetchThroughCache's freshness rule); this test holds them
 * to the REAL code:
 *
 *   - entityCollaborator.get runs through the real router (publicProcedure, the input schema) for the
 *     fixture's viewer; every statement the real Kysely client compiles must be the fixture's (exact text
 *     and arguments), and is answered with the fixture's rows;
 *   - auction.getAll runs through the real router at the fixture's instant, with the fixture's packed
 *     entry answering `redis.packed.get`; a served fixture never reaches the primary;
 *   - a served fixture's answer must be the fixture's superjson and devalue bytes;
 *   - a fixture marked `handBack` must take the path feed-go hands back: a post with collaborators reads
 *     their users, and a stale or missing auctions entry is refetched from the primary.
 *
 * feed-go serves both to a signed-in session only, always with the private Cache-Control; a signed-out
 * call is handed back to the app. internal/server/signedinreads_golden_test.go holds the Go routes to the
 * same fixtures. Faked: the process boundaries only (the replica under kyselyRead, the Prisma clients,
 * the cache cluster) and the clock.
 */

type Expect = { superjsonBody: string; devalueBody: string };
type Statement = { sql: string; args: unknown[]; rows: Record<string, unknown>[] };
type CollabFixture = {
  name: string;
  userId: number;
  input: Record<string, unknown>;
  statements: Statement[];
  handBack?: string;
  expect?: Expect;
};
type AuctionsFixture = {
  name: string;
  now: string;
  redis: Record<string, { packed: string }>;
  handBack?: string;
  expect?: Expect;
};

const golden = path.resolve(__dirname, '../../../../apps/feed-go/testdata/golden');
const load = <T>(dir: string): T[] =>
  readdirSync(path.join(golden, dir))
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(readFileSync(path.join(golden, dir, f), 'utf8')) as T);
const collabs = load<CollabFixture>('entity-collaborators');
const auctions = load<AuctionsFixture>('auctions');

const state = vi.hoisted(() => ({
  statements: [] as { sql: string; args: unknown[]; rows: unknown[] }[],
  sent: 0,
  failures: [] as string[],
  redis: {} as Record<string, { packed: string }>,
  reads: [] as string[],
}));

const kysely = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn() }));
vi.mock('~/server/db/kyselyDb.lazy', async () =>
  (await import('~/test-utils/kysely-raw-fake')).fakeKyselyDbLazy(kysely.read, kysely.write)
);

// One statement the replica is sent: matched to the fixture's by its exact text and arguments.
async function answer(strings: readonly string[], ...values: unknown[]) {
  const sql = strings.reduce((acc, piece, i) => acc + (i ? `$${i}` : '') + piece, '');
  const st = state.statements.find(
    (s) => s.sql === sql && JSON.stringify(s.args) === JSON.stringify(values)
  );
  if (!st) {
    state.failures.push(
      `a statement the fixture does not hold:\n${sql}\n${JSON.stringify(values)}`
    );
    return [];
  }
  state.sent++;
  return st.rows;
}

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterAll(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  state.sent = 0;
  state.failures = [];
  state.reads = [];
  kysely.read.mockReset().mockImplementation(answer);
  kysely.write.mockReset().mockImplementation(async () => {
    state.failures.push('a statement sent to the primary');
    return [];
  });
  redisMock.redis.packed.get.mockReset().mockImplementation(async (key: string) => {
    state.reads.push(`packed.get ${key}`);
    const packed = state.redis[key]?.packed;
    return packed ? unpack(Buffer.from(packed, 'base64')) : null;
  });
  // The refresh lock is always won, so a stale or missing entry goes to the primary.
  redisMock.redis.setNxKeepTtlWithEx.mockReset().mockResolvedValue(true);
  dbMock.dbRead.user.findMany.mockReset().mockResolvedValue([] as never);
  dbMock.dbWrite.auction.findMany.mockReset().mockResolvedValue([] as never);
});

const ctxFor = (user: Record<string, unknown> | undefined) =>
  ({
    user,
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    features: {},
  } as never);

const viewer = (id: number) => ({ id, username: 'viewer', isModerator: false, bannedAt: null });

describe('feed-go entity-collaborators golden: the real router over each fixture', () => {
  it('finds the fixtures: posts read, other types not, and a hand-back', () => {
    const served = collabs.filter((f) => !f.handBack);
    expect(served.length).toBeGreaterThanOrEqual(6);
    expect(served.filter((f) => f.statements.length).length).toBeGreaterThanOrEqual(3);
    expect(served.filter((f) => !f.statements.length).length).toBeGreaterThanOrEqual(3);
    expect(collabs.filter((f) => f.handBack === 'entity-collaborators-present')).not.toHaveLength(
      0
    );
  });

  for (const fixture of collabs) {
    it(`${fixture.name}: ${
      fixture.handBack ? 'the hand-back path' : 'statements and bytes'
    }`, async () => {
      state.statements = fixture.statements;
      const { entityCollaboratorRouter } = await import(
        '~/server/routers/entity-collaborator.router'
      );
      const caller = entityCollaboratorRouter.createCaller(ctxFor(viewer(fixture.userId)));
      const result = await caller.get({ ...fixture.input, authed: true } as never);
      expect(state.failures).toEqual([]);
      expect(state.sent).toBe(fixture.statements.length);
      if (fixture.handBack) {
        // Node goes on to read the collaborators' users: the case feed-go hands back.
        expect(dbMock.dbRead.user.findMany).toHaveBeenCalledTimes(1);
        return;
      }
      expect(dbMock.dbRead.user.findMany).not.toHaveBeenCalled();
      expect(JSON.stringify({ result: { data: superjson.serialize(result) } })).toBe(
        fixture.expect!.superjsonBody
      );
      expect(JSON.stringify({ result: { data: devalue.stringify(result) } })).toBe(
        fixture.expect!.devalueBody
      );
    });
  }

  it('answers the same `[]` to a moderator and to a signed-out visitor', async () => {
    const fixture = collabs.find((f) => f.name === 'post-without-collaborators')!;
    state.statements = fixture.statements;
    const { entityCollaboratorRouter } = await import(
      '~/server/routers/entity-collaborator.router'
    );
    for (const user of [{ ...viewer(9), isModerator: true }, undefined]) {
      const result = await entityCollaboratorRouter
        .createCaller(ctxFor(user))
        .get(fixture.input as never);
      expect(JSON.stringify({ result: { data: superjson.serialize(result) } })).toBe(
        fixture.expect!.superjsonBody
      );
    }
    expect(state.failures).toEqual([]);
  });
});

describe('feed-go auctions golden: the real router over each fixture', () => {
  it('finds the fixtures, and the key is the app key', () => {
    expect(auctions.filter((f) => !f.handBack).length).toBeGreaterThanOrEqual(4);
    expect(auctions.filter((f) => f.handBack === 'auctions-stale')).not.toHaveLength(0);
    expect(auctions.filter((f) => f.handBack === 'auctions-miss')).not.toHaveLength(0);
    // The fixtures (and feed-go's auctions.Key) name this key.
    expect(REDIS_KEYS.CACHES.ACTIVE_AUCTIONS).toBe('packed:caches:active-auctions');
  });

  for (const fixture of auctions) {
    it(`${fixture.name}: ${
      fixture.handBack ? 'the hand-back path' : 'bytes, from the entry'
    }`, async () => {
      state.redis = fixture.redis;
      vi.setSystemTime(new Date(fixture.now));
      const { auctionRouter } = await import('~/server/routers/auction.router');
      const result = await auctionRouter.createCaller(ctxFor(viewer(7001))).getAll();
      expect(state.reads[0]).toBe(`packed.get ${REDIS_KEYS.CACHES.ACTIVE_AUCTIONS}`);
      if (fixture.handBack) {
        // Node refetches from the primary under the refresh lock: the case feed-go hands back.
        expect(dbMock.dbWrite.auction.findMany).toHaveBeenCalledTimes(1);
        return;
      }
      expect(dbMock.dbWrite.auction.findMany).not.toHaveBeenCalled();
      expect(state.reads).toEqual([`packed.get ${REDIS_KEYS.CACHES.ACTIVE_AUCTIONS}`]);
      expect(JSON.stringify({ result: { data: superjson.serialize(result) } })).toBe(
        fixture.expect!.superjsonBody
      );
      expect(JSON.stringify({ result: { data: devalue.stringify(result) } })).toBe(
        fixture.expect!.devalueBody
      );
    });
  }
});
