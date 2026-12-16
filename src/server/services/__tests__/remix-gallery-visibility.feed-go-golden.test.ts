import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { Prisma } from '@prisma/client';
import * as devalue from 'devalue';
import superjson from 'superjson';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';

/**
 * The feed-go port of `placement.getRemixGalleryVisibility` (apps/feed-go, DESIGN.md §25) is held to the
 * fixtures in apps/feed-go/testdata/golden/remix-visibility: the statements the procedure sends, on which
 * pool, and the answer it gives (or the NOT_FOUND it throws) for the rows each fixture's primary and
 * replica hold. Those fixtures are written by gen-remix-visibility.mjs from TRANSCRIPTIONS of this
 * procedure; this test calls the real procedure, `placement.getRemixGalleryVisibility` on placementRouter
 * through a tRPC caller, so the publicProcedure middleware chain (origin, domain cap, token scope), the
 * input schema and the query body all run as the router has them: assertImageMediaVisible on the host
 * (assertImageVisibleToViewer, amIBlockedByUser, viewerCanSeeImageMedia), then getRemixGalleryVisibility.
 * A transcription that drifts from the code fails here, as does a gate added to the procedure that the
 * port does not hold, and feed-go's own golden tests (internal/remixgallery/visibility_golden_test.go,
 * internal/server/remixvisibility_golden_test.go) hold the port to the same fixtures. The caller's
 * context is the fixture's: its user (none signed out; a moderator where the fixture says so), a session
 * credential, its host and the host's domain features.
 *
 * What is faked: the process boundaries only. Both pools, Kysely and Prisma alike (each statement
 * answered from the fixture's rows, after its text, its arguments and its pool are checked), and the
 * cache cluster (the shared mock): the hosts cache's entry is the fixture's (a host with none is a
 * miss, which runs the real lookup statement), and the viewer's blocked-by list is the fixture's. The
 * viewer's `music` flag is the test environment's: off for every viewer but a moderator. A blocked-by
 * list the fixture's hash does not hold (a `fills` entry) is filled by BlockedByUsers' real
 * createUserCache callback: the primary's rows are the fill's (after its text, arguments and pool are
 * checked), and the field it writes back (packed hSet) must be the fill's `written` value, which
 * feed-go's write-back is held to byte for byte.
 */

type Statement = {
  name: string;
  pool: 'primary' | 'replica';
  sql: string;
  args: unknown[];
  rows: Record<string, unknown>[];
};
/** A missing hidden-preferences list: its callback's statement, its pool, its rows, what it writes. */
type Fill = {
  field: string;
  db: 'read' | 'write';
  sql: string;
  args: unknown[];
  rows: Record<string, unknown>[];
  written: { value: unknown };
};
type Fixture = {
  name: string;
  request: { host: string; input: string; viewerId: number | null; moderator: boolean };
  redis: {
    hosts: Record<string, { value: { hostId: number; notFound?: boolean } }>;
    hiddenPrefs: { key: string; fills: Fill[] };
  };
  blockedBy: number[] | null;
  expect: {
    level: number;
    domainLevels: number;
    statements: Statement[];
    superjsonBody?: string;
    devalueBody?: string;
    nodeError?: string;
  };
};

const dir = path.resolve(__dirname, '../../../../apps/feed-go/testdata/golden/remix-visibility');
const fixtures: Fixture[] = readdirSync(dir)
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(readFileSync(path.join(dir, f), 'utf8')));

/** feed-go's normalisation (remixgallery.NormalizeSQL): `--` comments dropped, then all whitespace. */
const normalize = (sql: string) =>
  sql
    .split('\n')
    .map((line) => (line.includes('--') ? line.slice(0, line.indexOf('--')) : line))
    .join('')
    .replace(/[ \t\r]/g, '');

const state = vi.hoisted(() => ({
  fixture: null as unknown as Fixture,
  used: {} as Record<string, number>,
  failures: [] as string[],
  fills: {} as Record<string, number>,
  writes: [] as { key: string; field: string; value: unknown }[],
}));

const answer = (pool: Statement['pool'], sql: string, values: unknown[]) => {
  const st = state.fixture.expect.statements.find(
    (s) => normalize(s.sql) === normalize(sql) && JSON.stringify(s.args) === JSON.stringify(values)
  );
  if (!st) {
    state.failures.push(
      `a statement the fixture does not hold (${pool}):\n${sql}\n${JSON.stringify(values)}`
    );
    return [];
  }
  state.used[st.name] = (state.used[st.name] ?? 0) + 1;
  if (st.pool !== pool) state.failures.push(`${st.name} sent to the ${pool}, fixture ${st.pool}`);
  return st.rows;
};

/** A Kysely statement, as the raw fake hands it over: the text split on its `$n` placeholders. */
const kyselyAnswer =
  (pool: Statement['pool']) =>
  async (strings: readonly string[], ...values: unknown[]) =>
    answer(
      pool,
      strings.reduce((acc, piece, i) => acc + (i ? `$${i}` : '') + piece, ''),
      values
    );

/** A Prisma `$queryRaw` tagged template: flattened as Prisma flattens it, `$n` placeholders. A fill of
 * the fixture's (the viewer's missing blocked-by list) is answered from its rows; anything else is one of
 * the fixture's statements. */
const prismaAnswer =
  (pool: Statement['pool']) =>
  async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const statement = Prisma.sql(strings, ...values);
    const fill = state.fixture.redis.hiddenPrefs.fills.find(
      (f) =>
        normalize(f.sql) === normalize(statement.text) &&
        JSON.stringify(f.args) === JSON.stringify(statement.values)
    );
    if (fill) {
      if ((fill.db === 'write' ? 'primary' : 'replica') !== pool)
        state.failures.push(`${fill.field} filled from the ${pool}, fixture ${fill.db}`);
      state.fills[fill.field] = (state.fills[fill.field] ?? 0) + 1;
      return fill.rows;
    }
    return answer(pool, statement.text, statement.values);
  };

const kysely = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn() }));
vi.mock('~/server/db/kyselyDb.lazy', async () =>
  (await import('~/test-utils/kysely-raw-fake')).fakeKyselyDbLazy(kysely.read, kysely.write)
);
const { placementRouter } = await import('~/server/routers/placement.router');
const { TokenScope } = await import('~/shared/constants/token-scope.constants');

/** The domain features the fixture's host carries: red and blue show mature content, green does not. */
const featuresOf = (host: string) =>
  host.startsWith('green.')
    ? { canViewNsfw: false, isGreen: true }
    : { canViewNsfw: true, isGreen: false };

/** `placement.getRemixGalleryVisibility` called through the router, for the fixture's viewer. */
async function procedure(fixture: Fixture) {
  const { viewerId, moderator, host, input } = fixture.request;
  const caller = placementRouter.createCaller({
    user: viewerId === null ? null : { id: viewerId, isModerator: moderator },
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    apiKeyId: null,
    req: { headers: { host } },
    res: { setHeader: () => undefined },
    cache: { edgeTTL: 0 },
    features: featuresOf(host),
    track: { action: vi.fn(() => Promise.resolve(true)) },
  } as never);
  return caller.getRemixGalleryVisibility(JSON.parse(input).json);
}

beforeEach(() => {
  state.used = {};
  state.failures = [];
  state.fills = {};
  state.writes = [];
  // The hosts cache's createCachedObject reads its entries with one packed MGET; `cachedAt` is now, so
  // no entry reads as stale.
  redisMock.redis.packed.mGet.mockImplementation(async (keys: string[]) =>
    keys.map((key) => {
      const entry = state.fixture.redis.hosts[key];
      return entry ? { ...entry.value, cachedAt: new Date() } : null;
    })
  );
  // amIBlockedByUser reads the viewer's cached blocked-by list.
  redisMock.redis.packed.hGet.mockImplementation(async (hashKey: string, field: string) => {
    if (
      hashKey !== `packed:user:${state.fixture.request.viewerId}:hidden-prefs` ||
      field !== 'blocked-by-users-2'
    )
      return null;
    if (!state.fixture.blockedBy) {
      // Not cached: the fill reads it, where the fixture holds one.
      if (!state.fixture.redis.hiddenPrefs.fills.some((f) => f.field === field))
        state.failures.push('the blocked-by list was read, but the fixture holds none');
      return null;
    }
    return state.fixture.blockedBy.map((id) => ({ id, username: `user${id}` }));
  });
  // A fill's write-back (createUserCache's get).
  redisMock.redis.packed.hSet.mockImplementation(
    async (key: string, field: string, value: unknown) => {
      state.writes.push({ key, field, value });
      return 1;
    }
  );
  kysely.read.mockReset().mockImplementation(kyselyAnswer('replica'));
  kysely.write.mockReset().mockImplementation(kyselyAnswer('primary'));
  // The Prisma reads (the owner's pending count) answer from the same fixture, through the shared
  // `~/server/db/client` mock.
  dbMock.dbRead.$queryRaw.mockImplementation(prismaAnswer('replica'));
  dbMock.dbWrite.$queryRaw.mockImplementation(prismaAnswer('primary'));
});

describe('feed-go remix-gallery visibility golden: the procedure over each fixture', () => {
  it('finds the fixtures: answers, NOT_FOUNDs, an owner and a moderator', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(11);
    expect(
      fixtures.filter((f) => f.expect.nodeError === 'NOT_FOUND').length
    ).toBeGreaterThanOrEqual(4);
    expect(fixtures.some((f) => f.request.moderator)).toBe(true);
    expect(
      fixtures.some((f) => f.expect.statements.some((s) => s.name === 'ownerPendingCount'))
    ).toBe(true);
    expect(fixtures.every((f) => f.expect.statements[0]?.name === 'hostVisible')).toBe(true);
    // A missing blocked-by list, answered and refused.
    const filled = fixtures.filter((f) => f.redis.hiddenPrefs.fills.length > 0);
    expect(filled.some((f) => f.expect.nodeError)).toBe(true);
    expect(filled.some((f) => !f.expect.nodeError)).toBe(true);
  });

  for (const fixture of fixtures) {
    it(`${fixture.name}: Node's statements and answer`, async () => {
      state.fixture = fixture;
      const run = procedure(fixture);
      if (fixture.expect.nodeError) {
        await expect(run).rejects.toMatchObject({ code: fixture.expect.nodeError });
      } else {
        const result = await run;
        expect(JSON.stringify({ result: { data: superjson.serialize(result) } })).toBe(
          fixture.expect.superjsonBody
        );
        expect(JSON.stringify({ result: { data: devalue.stringify(result) } })).toBe(
          fixture.expect.devalueBody
        );
      }
      expect(state.failures).toEqual([]);
      // Each missing list read once and written back as the fixture holds it; nothing else written.
      const fills = fixture.redis.hiddenPrefs.fills;
      expect(state.fills).toEqual(Object.fromEntries(fills.map((f) => [f.field, 1])));
      const prefsWrites = state.writes.filter((w) => w.key.endsWith(':hidden-prefs'));
      expect(JSON.parse(JSON.stringify(prefsWrites))).toEqual(
        fills.map((f) => ({
          key: fixture.redis.hiddenPrefs.key,
          field: f.field,
          value: f.written.value,
        }))
      );
      expect(state.used).toEqual(
        Object.fromEntries(fixture.expect.statements.map((s) => [s.name, 1]))
      );
    });
  }
});
