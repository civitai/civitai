/**
 * The feed-go port of `image.getGenerationData` (apps/feed-go, DESIGN.md §36) is held to the fixtures in
 * apps/feed-go/testdata/golden/generation-data: the statements the procedure sends (the image's
 * visibility, its generation fields, the models' faces), the cache entries and blocked-by list it reads,
 * and the answer it gives (or the NOT_FOUND it throws) for a signed-in session that is not a moderator.
 * Those fixtures are written by gen-generation-data.mjs from TRANSCRIPTIONS of this procedure; this test
 * calls the real procedure, `image.getGenerationData` on imageRouter through a tRPC caller, so the
 * publicProcedure middleware chain (origin, domain cap, token scope), the input schema and the query
 * body all run as the router has them: assertGenerationDataAccess, then getImageGenerationData with
 * assertImageVisibleToViewer, amIBlockedByUser, viewerCanSeeImageMedia, imageResourcesCache,
 * getImageGenerationFields and getServedModelNames. It runs over the same entries and rows, so a
 * transcription that drifts from the code fails here, as does a gate added to the procedure that the
 * port does not hold, and feed-go's own golden test (internal/server/generationdata_golden_test.go)
 * holds the port to the same fixtures. The caller's context is the fixture's viewer: its user, its
 * credential (a session's, with no API key, or an API key's tokenScope, apiKeyId, apiKeyType and
 * subject, as createContext sets them for a bearer: a full-scope personal key, a scoped key, an OAuth
 * client's token, each over a user who is not a moderator, so withModeratorRightsFor changes nothing),
 * the fixture's host and canViewNsfw. enforceTokenScope runs in the chain, so a key without MediaRead
 * gets its FORBIDDEN.
 *
 * What is faked: the process boundaries only. The database (every Kysely statement, eager and lazy,
 * answered from the fixture's rows after its text and arguments are checked; a json or jsonb column
 * parsed from the text Postgres prints, as pg parses it), the cache cluster (the shared mock: the
 * fixture's image-resources entry answers the packed MGET, its blocked-by field the packed HGET;
 * anything else is absent) and Flipt's kysely-hot-reads-7 (on, so the faces are read through Kysely).
 * An image-resources miss (a fixture with no entry) runs imageResourcesCache's lookupFn: its
 * `$queryRaw` is answered on the replica client from the fixture's `resources` statement after its
 * text and arguments are checked; a read on the primary client is a failure (the test environment
 * holds image-resource-use-write off and no lag flag, so Node reads the replica).
 * A capped image (a rating outside the domain cap, for a viewer who is not its owner on a session or a
 * full-scope key) runs managesPostCollection: its `$queryRaw` is answered on the replica client from the
 * fixture's `collection-manager` statement after its text and arguments are checked, so the real
 * withoutMediaReferences decides the answer for a viewer who does not manage the post's collection.
 * The clock is the fixture's instant. The viewer's `music` flag is the test environment's: off, as
 * every fixture holds it. Each fixture
 * names its own image, so imageResourcesCache's per-pod L1 never answers one fixture from another.
 */
import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import * as devalue from 'devalue';
import superjson from 'superjson';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import type * as KyselyDb from '~/server/db/kyselyDb';
import type * as FliptClient from '~/server/flipt/client';

type Statement = {
  name: string;
  sql: string;
  args: unknown[];
  columns: string[];
  json: string[];
  rows: unknown[][];
};
type Credential = {
  apiKeyId: number;
  apiKeyType: string;
  subject: { type: 'apiKey' | 'oauth'; id: number | string };
  /** A TokenScope bigint, as decimal text. */
  tokenScope: string;
};
type Fixture = {
  name: string;
  now: string;
  viewer: { id: number; showNsfw: boolean; browsingLevel: number };
  credential: Credential | null;
  host: string;
  canViewNsfw: boolean;
  music: boolean;
  request: { input: string };
  redis: {
    packed: Record<string, { value: unknown }>;
    hiddenPrefs: { key: string; fields: Record<string, string> };
  };
  blockedBy: number[] | null;
  statements: Statement[];
  expect: { error?: string; errorBody?: string; superjsonBody?: string; devalueBody?: string };
};

const dir = path.resolve(__dirname, '../../../../apps/feed-go/testdata/golden/generation-data');
const fixtures: Fixture[] = readdirSync(dir)
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(readFileSync(path.join(dir, f), 'utf8')));

const state = vi.hoisted(() => ({
  fixture: null as unknown as Fixture,
  used: [] as string[],
  failures: [] as string[],
}));

/** Answers a Kysely statement from the fixture, after checking its text and arguments. */
const answer = vi.hoisted(() => async (strings: readonly string[], ...values: unknown[]) => {
  const sql = strings.reduce((acc, piece, i) => acc + (i ? `$${i}` : '') + piece, '');
  const st = state.fixture.statements.find((s) => s.sql === sql);
  if (!st) {
    state.failures.push(`a statement the fixture does not hold:\n${sql}`);
    return [];
  }
  state.used.push(st.name);
  if (JSON.stringify(values) !== JSON.stringify(st.args))
    state.failures.push(
      `${st.name} args ${JSON.stringify(values)}, fixture ${JSON.stringify(st.args)}`
    );
  // As pg hands the rows back: a json or jsonb column parsed from its text.
  return st.rows.map((row) =>
    Object.fromEntries(
      st.columns.map((c, i) => [
        c,
        st.json.includes(c) && typeof row[i] === 'string' ? JSON.parse(row[i] as string) : row[i],
      ])
    )
  );
});

vi.mock('~/server/db/kyselyDb', async (importOriginal) => {
  const { fakeKysely } = await import('~/test-utils/kysely-raw-fake');
  const db = fakeKysely(answer);
  return { ...(await importOriginal<typeof KyselyDb>()), kyselyRead: db, kyselyWrite: db };
});
vi.mock('~/server/db/kyselyDb.lazy', async () =>
  (await import('~/test-utils/kysely-raw-fake')).fakeKyselyDbLazy(answer, answer)
);
// kysely-hot-reads-7 picks the client getServedModelNames reads the faces with; on, Kysely. Every
// other flag answers as the test environment answers it.
vi.mock('~/server/flipt/client', async (importOriginal) => {
  const actual = await importOriginal<typeof FliptClient>();
  return {
    ...actual,
    isFlipt: vi.fn(async (...args: Parameters<typeof actual.isFlipt>) =>
      args[0] === 'kysely-hot-reads-7' ? true : actual.isFlipt(...args)
    ),
  };
});

const { imageRouter } = await import('~/server/routers/image.router');
const { TokenScope } = await import('~/shared/constants/token-scope.constants');
const { router } = await import('~/server/trpc');
const { createServerSideHelpers } = await import('@trpc/react-query/server');
const { createFeedGoSsrPrefetch } = await import('~/server/trpc/feed-go-ssr-prefetch');
const { buildTransformer, writeSerializeWithFallback } = await import(
  '~/shared/utils/trpc-union-transformer'
);
const { applyImageDetailInputEffect } = await import('~/server/page-data/image-detail');

/** A fixture value with its `{ "$date": iso }` markers made Dates, as msgpackr unpacks them. */
const revive = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(revive);
  if (v && typeof v === 'object') {
    const keys = Object.keys(v);
    if (keys.length === 1 && keys[0] === '$date') return new Date((v as { $date: string }).$date);
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, revive(x)]));
  }
  return v;
};

/**
 * The tRPC context of the fixture's viewer and credential, as createContext builds it (the caller's, and
 * the SSR helpers').
 */
function contextOf(fixture: Fixture) {
  const credential = fixture.credential;
  return {
    user: {
      id: fixture.viewer.id,
      isModerator: false,
      showNsfw: fixture.viewer.showNsfw,
      browsingLevel: fixture.viewer.browsingLevel,
    },
    acceptableOrigin: true,
    tokenScope: credential ? BigInt(credential.tokenScope) : TokenScope.Full,
    apiKeyId: credential?.apiKeyId ?? null,
    ...(credential ? { apiKeyType: credential.apiKeyType, subject: credential.subject } : {}),
    req: { headers: { host: fixture.host } },
    res: { setHeader: () => undefined },
    cache: { edgeTTL: 0 },
    features: { canViewNsfw: fixture.canViewNsfw },
    track: { action: vi.fn(() => Promise.resolve(true)) },
  };
}

/** `image.getGenerationData` called through the router, for the fixture's viewer and credential. */
async function procedure(fixture: Fixture) {
  const caller = imageRouter.createCaller(contextOf(fixture) as never);
  return caller.getGenerationData(JSON.parse(fixture.request.input).json);
}

/**
 * The app's HTTP response body to the fixture's unbatched GET: the image router mounted as `image` on the
 * app's own tRPC instance (its transformer and errorFormatter) behind tRPC's fetch handler. `data.stack`,
 * which tRPC adds outside production only, is dropped.
 */
async function responseBody(fixture: Fixture) {
  const { router } = await import('~/server/trpc');
  const { fetchRequestHandler } = await import('@trpc/server/adapters/fetch');
  const url = `http://localhost/api/trpc/image.getGenerationData?input=${encodeURIComponent(
    fixture.request.input
  )}`;
  const res = await fetchRequestHandler({
    endpoint: '/api/trpc',
    req: new Request(url, { method: 'GET' }),
    router: router({ image: imageRouter }),
    createContext: () => contextOf(fixture) as never,
  });
  const body = (await res.json()) as { error?: { json?: { data?: { stack?: unknown } } } };
  delete body.error?.json?.data?.stack;
  return { status: res.status, body: JSON.stringify(body) };
}

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterAll(() => {
  vi.useRealTimers();
});

/**
 * A Prisma `$queryRaw` call's Postgres text (`$1` placeholders) and values: a `Prisma.sql` object
 * (its `.text`; `.sql` holds `?` placeholders), or a tagged template.
 */
function prismaQuery(args: unknown[]): { sql: string; values: unknown[] } {
  const [first, ...rest] = args;
  if (first && typeof first === 'object' && 'text' in first && 'values' in first) {
    const q = first as { text: string; values: unknown[] };
    return { sql: q.text, values: q.values };
  }
  const strings = first as readonly string[];
  return {
    sql: strings.reduce((acc, piece, i) => acc + (i ? `$${i}` : '') + piece, ''),
    values: rest,
  };
}

beforeEach(() => {
  state.used = [];
  state.failures = [];
  // imageResourcesCache's lookupFn on a miss: the replica, answered from the fixture's `resources`.
  dbMock.dbRead.$queryRaw.mockImplementation((async (...args: unknown[]) => {
    const { sql, values } = prismaQuery(args);
    // managesPostCollection, for a capped image: answered from the fixture's `collection-manager`.
    const manager = sql.includes('"CollectionContributor"');
    // Any other raw read answers as the shared mock's default does (no rows).
    if (!manager && !sql.includes('"ImageResourceNew"')) return [];
    const name = manager ? 'collection-manager' : 'resources';
    const st = state.fixture.statements.find((s) => s.name === name && s.sql === sql);
    if (!st) {
      state.failures.push(`a ${name} read the fixture does not hold:\n${sql}`);
      return [];
    }
    state.used.push(st.name);
    if (JSON.stringify(values) !== JSON.stringify(st.args))
      state.failures.push(
        `${st.name} args ${JSON.stringify(values)}, fixture ${JSON.stringify(st.args)}`
      );
    return st.rows.map((row) => Object.fromEntries(st.columns.map((c, i) => [c, row[i]])));
  }) as never);
  dbMock.dbWrite.$queryRaw.mockImplementation((async (...args: unknown[]) => {
    const { sql } = prismaQuery(args);
    if (sql.includes('"ImageResourceNew"'))
      state.failures.push(`an image-resources lookup on the primary:\n${sql}`);
    return [];
  }) as never);
  redisMock.redis.packed.mGet.mockImplementation(async (keys: string[]) =>
    keys.map((key) => {
      const entry = state.fixture.redis.packed[key];
      return entry ? revive(entry.value) : null;
    })
  );
  redisMock.redis.packed.hGet.mockImplementation(async (hashKey: string, field: string) => {
    if (hashKey !== state.fixture.redis.hiddenPrefs.key || field !== 'blocked-by-users-2')
      return null;
    if (!state.fixture.blockedBy) {
      state.failures.push('the blocked-by list was read, but the fixture holds none');
      return null;
    }
    return state.fixture.blockedBy.map((id) => ({ id, username: `user${id}` }));
  });
});

describe('feed-go generation-data golden: the procedure over each fixture', () => {
  it('finds the fixtures: answers, faces reads, cache entries and NOT_FOUNDs', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(8);
    const names = fixtures.flatMap((f) => f.statements.map((s) => s.name));
    expect(names.filter((n) => n === 'faces').length).toBeGreaterThanOrEqual(3);
    expect(
      fixtures.filter((f) => Object.keys(f.redis.packed).length).length
    ).toBeGreaterThanOrEqual(6);
    expect(fixtures.filter((f) => f.expect.error).length).toBeGreaterThanOrEqual(2);
    // An image-resources miss looked up on the replica: one with rows, one without.
    expect(names.filter((n) => n === 'resources').length).toBeGreaterThanOrEqual(2);
    // A capped image's collection-manager read: a manager (the media kept) and not (withheld).
    const managers = fixtures.flatMap((f) =>
      f.statements.filter((s) => s.name === 'collection-manager').map((s) => s.rows[0]?.[0])
    );
    expect(managers).toContain(true);
    expect(managers).toContain(false);
    expect(fixtures.every((f) => f.music === false)).toBe(true);
    // Every credential kind the port decides: a full-scope personal key, a scoped key (answered, not
    // found, refused), an OAuth client's token.
    const subjects = fixtures.map((f) => f.credential?.subject.type ?? 'session');
    expect(subjects.filter((s) => s === 'apiKey').length).toBeGreaterThanOrEqual(5);
    expect(subjects.filter((s) => s === 'oauth').length).toBeGreaterThanOrEqual(1);
    expect(
      fixtures.filter((f) => f.credential && BigInt(f.credential.tokenScope) !== TokenScope.Full)
        .length
    ).toBeGreaterThanOrEqual(4);
    expect(
      fixtures.filter((f) => f.expect.error === 'FORBIDDEN' && f.expect.errorBody).length
    ).toBe(fixtures.filter((f) => f.expect.error === 'FORBIDDEN').length);
    expect(fixtures.filter((f) => f.expect.error === 'FORBIDDEN').length).toBeGreaterThanOrEqual(1);
  });

  for (const fixture of fixtures) {
    it(`${fixture.name}: Node's statements and answer`, async () => {
      state.fixture = fixture;
      vi.setSystemTime(new Date(fixture.now));
      const run = procedure(fixture);
      if (fixture.expect.error) {
        await expect(run).rejects.toMatchObject({ code: fixture.expect.error });
        if (fixture.expect.errorBody) {
          // The bytes the app writes for it, which feed-go's golden test requires of its own answer.
          const { status, body } = await responseBody(fixture);
          expect(status).toBe(403);
          expect(body).toBe(fixture.expect.errorBody);
        }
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
      expect(state.used).toEqual(fixture.statements.map((s) => s.name));
    });
  }
});

/**
 * The image page's SSR prefetch via feed-go (`prefetchGenerationData`, DESIGN.md §36.6): seeded with
 * feed-go's answer to a fixture, which feed-go's TestGenerationDataSSRGolden holds to be the envelope of
 * the fixture's superjson body (`result.data`, the bytes this file's procedure test holds the real
 * procedure to), the page's dehydrated state must be byte-identical to the one the real procedure's own
 * `prefetch` leaves, in both SSR write formats (superjson, and devalue under TRPC_WRITE_DEVALUE); and the
 * real procedure must not have run. A hand-back (on-site, or any other reason) runs the real procedure,
 * whose value is the one seeded; a NOT_FOUND hand-back leaves no query, exactly as the plain prefetch.
 */
describe("feed-go generation-data golden: the image page's SSR prefetch via feed-go", () => {
  const appRouter = router({ image: imageRouter });
  const formats = [
    ['superjson', buildTransformer(superjson.serialize)],
    ['devalue', buildTransformer(writeSerializeWithFallback)],
  ] as const;

  /** The golden tRPC body's `result.data`: what feed-go's SSR serve endpoint answers. */
  const envelope = (body: string) => JSON.stringify(JSON.parse(body).result.data);

  function pagePrefetch(fixture: Fixture, answer: () => Response) {
    const fetchMock = vi.fn<typeof fetch>(async () => answer());
    const outcomes: unknown[] = [];
    const prefetch = createFeedGoSsrPrefetch({
      config: {
        url: 'http://feed-go.test:9090/internal/serve/image.getInfinite',
        timeoutMs: 1_000,
        parityRate: 0,
        maxInFlight: 16,
      },
      enabled: () => false,
      queryEnabled: (procedure) => procedure === 'image.getGenerationData',
      fetch: fetchMock,
      random: () => 0,
      record: (outcome, _req, reason, procedure) => outcomes.push([outcome, reason, procedure]),
    });
    const req = { url: `/images/${fixture.name}`, headers: { host: fixture.host } };
    const session = { user: { id: fixture.viewer.id, isModerator: false } as never };
    // The page's request flags: the fixture's (the procedure's context reads the same object).
    const features = { canViewNsfw: fixture.canViewNsfw };
    const run = (ssg: never) => {
      const input = JSON.parse(fixture.request.input).json;
      return prefetch.prefetchGenerationData({
        ssg,
        req,
        session,
        input,
        // What the page passes (image-detail.ts): the middleware's in-place effect on a served input.
        onServed: () => applyImageDetailInputEffect(input, { req, session, features }),
      });
    };
    return { fetchMock, outcomes, run };
  }

  const served = (fixture: Fixture) => () =>
    new Response(envelope(fixture.expect.superjsonBody!), {
      status: 200,
      headers: { 'x-feed-go-served': 'go', 'content-type': 'application/json' },
    });
  const handedBack = (reason: string) => () =>
    new Response(null, {
      status: 204,
      headers: { 'x-feed-go-served': 'node', 'x-feed-go-handback-reason': reason },
    });

  // A credential fixture is not a page prefetch: the page forwards its session cookies, never an API key
  // (the procedure test above holds those fixtures).
  const pageFixtures = fixtures.filter((f) => !f.credential);
  it('runs over every session fixture and skips only the credential ones', () => {
    expect(pageFixtures.length).toBeGreaterThan(0);
    expect(fixtures.length - pageFixtures.length).toBeGreaterThanOrEqual(7);
  });

  for (const fixture of pageFixtures) {
    for (const [format, transformer] of formats) {
      const newSsg = () =>
        createServerSideHelpers({
          router: appRouter,
          ctx: contextOf(fixture) as never,
          transformer,
        });
      // A fresh object per call, as the page builds `{ id }` per render.
      const input = () => JSON.parse(fixture.request.input).json;

      /** The real procedure's own prefetch: the state the page dehydrates today. */
      async function nodeState() {
        state.used = [];
        const ssg = newSsg();
        await ssg.image.getGenerationData.prefetch(input());
        const used = state.used;
        state.used = [];
        return { dehydrated: JSON.stringify(ssg.dehydrate()), used };
      }

      if (!fixture.expect.error) {
        it(`${fixture.name} (${format}): feed-go's answer dehydrates byte for byte as the real procedure's`, async () => {
          state.fixture = fixture;
          vi.setSystemTime(new Date(fixture.now));
          const node = await nodeState();
          // Positive control: Node's own prefetch ran the procedure (its image-resources lookup may be
          // answered from the per-pod L1 the procedure test above filled, so the visibility statement
          // is what is required here; that test holds the full list).
          expect(node.used).toContain('visibility');

          const page = pagePrefetch(fixture, served(fixture));
          const ssg = newSsg();
          await page.run(ssg as never);
          expect(page.outcomes).toEqual([['served', undefined, 'image.getGenerationData']]);
          // The real procedure did not run: none of its statements were sent.
          expect(state.used).toEqual([]);
          expect(JSON.stringify(ssg.dehydrate())).toBe(node.dehydrated);
          // What was asked: the page's input and host, and the page's own viewer.
          const body = JSON.parse(String(page.fetchMock.mock.calls[0][1]?.body));
          expect(body.input).toBe(fixture.request.input);
          expect(body.headers).toEqual({
            host: fixture.host,
            'x-feed-go-ssr-viewer': String(fixture.viewer.id),
          });
          expect(state.failures).toEqual([]);
        });
      }

      it(`${fixture.name} (${format}): a hand-back runs the real procedure, whose value is seeded`, async () => {
        state.fixture = fixture;
        vi.setSystemTime(new Date(fixture.now));
        const node = await nodeState();
        const reason = fixture.expect.error
          ? 'generation-data-image-not-visible'
          : 'generation-data-on-site';
        const page = pagePrefetch(fixture, handedBack(reason));
        const ssg = newSsg();
        await page.run(ssg as never);
        expect(page.outcomes).toEqual([['fallback', reason, 'image.getGenerationData']]);
        // The real procedure ran, sending what Node's own prefetch sent.
        expect(node.used).toContain('visibility');
        expect(state.used).toEqual(node.used);
        expect(JSON.stringify(ssg.dehydrate())).toBe(node.dehydrated);
        // Positive control: a served fixture dehydrates its query; a NOT_FOUND dehydrates none.
        const queries = (ssg.queryClient.getQueryCache().getAll() ?? []).filter(
          (q) => q.state.status === 'success'
        );
        expect(queries).toHaveLength(fixture.expect.error ? 0 : 1);
        expect(state.failures).toEqual([]);
      });
    }
  }
});
