import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import * as devalue from 'devalue';
import superjson from 'superjson';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { getUserSearchHydrationSchema } from '~/server/schema/user.schema';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * The feed-go ports of two chrome reads (apps/feed-go, DESIGN.md §42), `placement.getFreeStanding` and
 * `user.getSearchHydration`, are held to the fixtures in apps/feed-go/testdata/golden/free-standing and
 * .../search-hydration. gen-chrome-reads.mjs writes them from TRANSCRIPTIONS (the compiled count
 * statements, countFreeTier's sequence, the day start, imageForViewer's strip, the fetch's key order);
 * this test holds them to the REAL code:
 *
 *   - getFreeStanding runs through the real placement router (protectedProcedure, the input schema,
 *     assertPromotionSurfaceReadable) for the fixture's viewer at the fixture's instant; every statement
 *     the real Kysely client compiles must be one of the fixture's (exact text and arguments), each sent
 *     once, and is answered with the fixture's rows;
 *   - getSearchHydration runs the real handler over the schema-parsed input, through the real
 *     profilePictureCache, with the fixture's cache entries answering the packed MGET; every id is
 *     answered by the cache, so the lookup must never run;
 *   - the answer must be the fixture's superjson and devalue bytes.
 *
 * feed-go serves getSearchHydration to a signed-in session only, always with the private
 * Cache-Control; a signed-out call is handed back to the app.
 *
 * It also pins what feed-go hands back for getFreeStanding: a signed-out or banned viewer is refused
 * (401 / 403), and so are `storyline` and a promotion surface without its own flag (`creatorPromotions` or `sponsoredModelSlots`).
 * internal/server/chromereads_golden_test.go holds the Go routes to the same fixtures. Faked: the process
 * boundaries only (the replica under kyselyRead, the cache cluster) and the clock.
 */

type Statement = { name: string; sql: string; args: unknown[]; rows: Record<string, unknown>[] };
type FreeStandingFixture = {
  name: string;
  now: string;
  userId: number;
  input: Record<string, unknown>;
  statements: Statement[];
  expect: { superjsonBody: string; devalueBody: string };
};
type SearchHydrationFixture = {
  name: string;
  input: { ids: number[] };
  redis: Record<string, { value: Record<string, unknown> }>;
  expect: { superjsonBody: string; devalueBody: string };
};

const golden = path.resolve(__dirname, '../../../../apps/feed-go/testdata/golden');
const load = <T>(dir: string): T[] =>
  readdirSync(path.join(golden, dir))
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(readFileSync(path.join(golden, dir, f), 'utf8')) as T);
const freeStanding = load<FreeStandingFixture>('free-standing');
const searchHydration = load<SearchHydrationFixture>('search-hydration');

const state = vi.hoisted(() => ({
  statements: [] as { name: string; sql: string; args: unknown[]; rows: unknown[] }[],
  sent: [] as string[],
  failures: [] as string[],
  redis: {} as Record<string, { value: Record<string, unknown> }>,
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
  state.sent.push(st.name);
  return st.rows;
}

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

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterAll(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  state.sent = [];
  state.failures = [];
  kysely.read.mockReset().mockImplementation(answer);
  kysely.write.mockReset().mockImplementation(async () => {
    state.failures.push('a statement sent to the primary');
    return [];
  });
  redisMock.redis.packed.mGet.mockImplementation(async (keys: string[]) =>
    keys.map((key) => {
      const entry = state.redis[key];
      return entry ? revive(entry.value) : null;
    })
  );
  dbMock.dbRead.$queryRaw.mockReset();
  dbMock.dbWrite.$queryRaw.mockReset();
});

async function placementCallerFor(user: Record<string, unknown> | undefined, features = {}) {
  const { placementRouter } = await import('~/server/routers/placement.router');
  return placementRouter.createCaller({
    user,
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    features: { isGreen: false, stickers: true, stickerPlacement: true, ...features },
  } as never) as unknown as { getFreeStanding: (input: unknown) => Promise<unknown> };
}

const viewer = (id: number) => ({ id, username: 'viewer', isModerator: false, bannedAt: null });

describe('feed-go free-standing golden: the real router over each fixture', () => {
  it('finds the fixtures, with every count chain among them', () => {
    expect(freeStanding.length).toBeGreaterThanOrEqual(6);
    const names = new Set(freeStanding.flatMap((f) => f.statements.map((s) => s.name)));
    expect(names).toEqual(
      new Set(['today', 'today-team', 'today-event', 'here', 'here-team', 'here-event'])
    );
  });

  for (const fixture of freeStanding) {
    it(`${fixture.name}: statements and bytes`, async () => {
      state.statements = fixture.statements;
      vi.setSystemTime(new Date(fixture.now));
      const caller = await placementCallerFor(viewer(fixture.userId));
      const result = await caller.getFreeStanding({ ...fixture.input });
      expect(state.failures).toEqual([]);
      // Node runs the two chains in parallel: the same statements, each once, in either interleaving.
      expect([...state.sent].sort()).toEqual(fixture.statements.map((s) => s.name).sort());
      expect(JSON.stringify({ result: { data: superjson.serialize(result) } })).toBe(
        fixture.expect.superjsonBody
      );
      expect(JSON.stringify({ result: { data: devalue.stringify(result) } })).toBe(
        fixture.expect.devalueBody
      );
    });
  }

  it('refuses what feed-go hands back, before any statement', async () => {
    const fixture = freeStanding.find((f) => f.name === 'none')!;
    state.statements = fixture.statements;
    vi.setSystemTime(new Date(fixture.now));
    const sticker = { surface: 'sticker', targetType: 'image', targetId: 1 };
    for (const [user, input, features, code] of [
      [undefined, sticker, {}, 'UNAUTHORIZED'],
      [
        { ...viewer(fixture.userId), bannedAt: new Date('2026-12-01T00:00:00.000Z') },
        sticker,
        {},
        'FORBIDDEN',
      ],
      [viewer(fixture.userId), { ...sticker, surface: 'storyline' }, {}, 'UNAUTHORIZED'],
      [
        viewer(fixture.userId),
        { surface: 'galleryPromotion', targetType: 'model', targetId: 1 },
        {},
        'UNAUTHORIZED',
      ],
      [
        viewer(fixture.userId),
        { surface: 'modelPromotion', targetType: 'model', targetId: 1 },
        {},
        'UNAUTHORIZED',
      ],
    ] as const) {
      const caller = await placementCallerFor(
        user as Record<string, unknown> | undefined,
        features
      );
      await expect(caller.getFreeStanding(input)).rejects.toMatchObject({ code });
    }
    expect(state.sent).toEqual([]);
    // Control: a promotion surface is read once creatorPromotions is on (the gate is the flag).
    const caller = await placementCallerFor(viewer(fixture.userId), { creatorPromotions: true });
    await caller.getFreeStanding({ surface: 'galleryPromotion', targetType: 'model', targetId: 1 });
    expect(state.sent.length).toBeGreaterThan(0);
  });
});

describe('feed-go search-hydration golden: the real handler over each fixture', () => {
  it('finds the fixtures, with entries and notFound markers among them', () => {
    expect(searchHydration.length).toBeGreaterThanOrEqual(5);
    const values = searchHydration.flatMap((f) => Object.values(f.redis).map((e) => e.value));
    expect(values.filter((v) => v.notFound === true).length).toBeGreaterThanOrEqual(2);
    expect(values.filter((v) => v.url).length).toBeGreaterThanOrEqual(8);
  });

  for (const fixture of searchHydration) {
    it(`${fixture.name}: bytes, the cache answering every id`, async () => {
      state.redis = fixture.redis;
      vi.resetModules();
      const { getUserSearchHydrationHandler } = await import(
        '~/server/controllers/user.controller'
      );
      const input = getUserSearchHydrationSchema.parse({ ...fixture.input, authed: true });
      const result = await getUserSearchHydrationHandler({ input });
      expect(dbMock.dbRead.$queryRaw).not.toHaveBeenCalled();
      expect(dbMock.dbWrite.$queryRaw).not.toHaveBeenCalled();
      expect(JSON.stringify({ result: { data: superjson.serialize(result) } })).toBe(
        fixture.expect.superjsonBody
      );
      expect(JSON.stringify({ result: { data: devalue.stringify(result) } })).toBe(
        fixture.expect.devalueBody
      );
    });
  }
});
