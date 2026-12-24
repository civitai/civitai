import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import superjson from 'superjson';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// `edgeCacheIt` returns early when `!isProd`, so the header it sets in production is only computed
// with this mocked true (as in `middleware.trpc.edge-cache-crawler.test.ts`).
vi.mock('~/env/other', () => ({ isDev: false, isProd: true, isTest: false, isPreview: false }));
vi.mock('~/env/client', () => ({
  env: {
    NEXT_PUBLIC_BASE_URL: 'http://localhost:3000',
    NEXT_PUBLIC_CIVITAI_LINK: 'http://localhost:3000',
  },
  formatErrors: () => [],
}));

import { dbMock } from '~/__tests__/mocks/db.mock';
import type { Context } from '~/server/createContext';
import { buildTrpcCacheHeaders } from '~/server/trpc/edge-cache-headers';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * The feed-go port of `bug.getLatest` (apps/feed-go, DESIGN.md §39.3.1) reads the request's domain
 * color from the Host as applyRequestDomainColor does, and answers with the Cache-Control edgeCacheIt
 * gives the procedure. This test holds the fixtures in apps/feed-go/testdata/golden/site-chrome (the
 * `bug-latest-*` ones) to the REAL route, not a transcription:
 *
 *   - each fixture's SERVER_DOMAIN_* configuration is set as the app reads it (serverDomainMap is
 *     built from the environment at import, so every fixture imports afresh), and
 *     getRequestDomainColor is asked the fixture's Host: it must answer the fixture's color;
 *   - the real `bugRouter.getLatest` runs through its whole middleware chain (publicProcedure,
 *     applyRequestDomainColor, edgeCacheIt) for that Host, signed out and signed in, with the fixture's
 *     row behind `bug.findFirst`: it must send the fixture's findFirst arguments and answer the
 *     fixture's bytes;
 *   - the context's cache, as edgeCacheIt leaves it, goes through buildTrpcCacheHeaders (what the
 *     route's responseMeta sends): it must be the fixture's Cache-Control.
 *
 * feed-go's TestSiteChromeGolden loads the same SERVER_DOMAIN_* values through its own config and
 * requires the same color (by the statement it sends), bytes and Cache-Control. Faked: the replica's
 * `bug.findFirst` and the clock; the context's cache is seeded as createContext seeds it.
 */

type Fixture = {
  name: string;
  procedure: string;
  now: string;
  serverDomains?: Record<'green' | 'blue' | 'red', { primary: string; aliases: string[] }>;
  host?: string;
  domain?: string;
  db?: { findFirstArgs: unknown; row: { updatedAt: string } | null };
  cacheControl?: string;
  expect: { superjsonBody: string };
};

const dir = path.resolve(__dirname, '../../../../apps/feed-go/testdata/golden/site-chrome');
const fixtures: Fixture[] = readdirSync(dir)
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(readFileSync(path.join(dir, f), 'utf8')) as Fixture)
  .filter((f) => f.procedure === 'bug.getLatest');

const revive = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(revive);
  if (v && typeof v === 'object') {
    const keys = Object.keys(v);
    if (keys.length === 1 && keys[0] === '$date') return new Date((v as { $date: string }).$date);
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, revive(x)]));
  }
  return v;
};

const state = { fixture: null as unknown as Fixture, args: [] as unknown[] };

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

beforeEach(() => {
  state.args = [];
  dbMock.dbRead.bug.findFirst.mockReset().mockImplementation((async (args: unknown) => {
    state.args.push(args);
    const row = state.fixture.db?.row;
    return row ? { updatedAt: new Date(row.updatedAt) } : null;
  }) as never);
});

function stubDomains(f: Fixture) {
  for (const color of ['green', 'blue', 'red'] as const) {
    const d = f.serverDomains![color];
    const up = color.toUpperCase();
    vi.stubEnv(`SERVER_DOMAIN_${up}`, d.primary);
    vi.stubEnv(`SERVER_DOMAIN_${up}_ALIASES`, d.aliases.join(','));
  }
}

// createContext's seed (src/server/createContext.ts): cacheable only signed out.
const seed = (signedIn: boolean) => ({
  browserTTL: signedIn ? 0 : 60,
  edgeTTL: signedIn ? 0 : 60,
  staleWhileRevalidate: signedIn ? 0 : 30,
  canCache: true,
  skip: false,
});

describe('feed-go bug-latest golden: the real route, Host to Cache-Control', () => {
  it('finds the bug-latest fixtures, each with a configuration, a Host and a header', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(5);
    for (const f of fixtures) {
      expect(f.serverDomains, f.name).toBeDefined();
      expect(f.host, f.name).toBeTruthy();
      expect(f.cacheControl, f.name).toBeTruthy();
    }
    // The walk's two cases that differ from the board color, and no color at all, are all here.
    expect(new Set(fixtures.map((f) => f.domain))).toEqual(new Set(['', 'green', 'blue', 'red']));
  });

  for (const fixture of fixtures) {
    for (const signedIn of [false, true]) {
      it(`${fixture.name}, ${
        signedIn ? 'signed in' : 'signed out'
      }: color, query, bytes, header`, async () => {
        state.fixture = fixture;
        vi.setSystemTime(new Date(fixture.now));
        stubDomains(fixture);
        vi.resetModules();
        const { getRequestDomainColor } = await import('~/server/utils/server-domain');
        expect(getRequestDomainColor({ headers: { host: fixture.host } }) ?? '').toBe(
          fixture.domain
        );

        const { bugRouter } = await import('~/server/routers/bug.router');
        const { createCallerFactory } = await import('~/server/trpc');
        const root = {
          user: signedIn ? { id: 7001, username: 'viewer' } : undefined,
          acceptableOrigin: true,
          tokenScope: TokenScope.Full,
          req: { headers: { host: fixture.host }, query: {} },
          cache: seed(signedIn),
          features: { canViewNsfw: true },
        };
        const caller = createCallerFactory(bugRouter)(root as unknown as Context);
        const result = await caller.getLatest(signedIn ? ({ authed: true } as never) : {});

        expect(state.args).toEqual([revive(fixture.db?.findFirstArgs)]);
        expect(JSON.stringify({ result: { data: superjson.serialize(result) } })).toBe(
          fixture.expect.superjsonBody
        );
        const { headers } = buildTrpcCacheHeaders({
          cache: root.cache,
          type: 'query',
          errorCount: 0,
          paths: ['bug.getLatest'],
        });
        expect(headers['Cache-Control']).toBe(fixture.cacheControl);
      });
    }
  }
});
