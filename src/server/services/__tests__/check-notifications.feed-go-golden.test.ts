/**
 * The feed-go port of `user.checkNotifications` (apps/feed-go, DESIGN.md §35) is held to the fixtures in
 * apps/feed-go/testdata/golden/check-notifications: the notification service's answers to the count
 * call (each attempt, retries included), the statements the handler sends to the replica, the two
 * Prisma reads it makes, and the answer it gives for a signed-in session that is not a moderator. Those
 * fixtures are written by gen-check-notifications.mjs from TRANSCRIPTIONS of this code; this test runs
 * the real checkUserNotificationsHandler (getUserNotificationCount and the shared notifications client,
 * summarizeUnreadCounts, countHeldMysteryBoxes and mysteryBoxesHiddenIn, countUnclaimedPrizes,
 * getPendingPlacementCounts, getPendingCollectionReviewCounts with requestServableLevels and
 * credentialViews) over the same answers and rows, so a transcription that drifts from the code fails
 * here, and feed-go's own golden test (internal/server/checknotifications_golden_test.go) holds the
 * port to the same fixtures.
 *
 * What is faked: the process boundaries only. The notification service at fetch (each attempt
 * answered from the fixture after its URL, method, body and token are checked), the replica (every
 * Kysely statement and the review statement answered from the fixture's rows after their text and
 * arguments are checked; a fixture's failing statement throws), the two Prisma reads (their arguments
 * checked), the cache cluster (no browsing-settings addons: the defaults) and the Flipt client
 * (`kysely-hot-reads-7` on). Each fixture runs an hour after the one before, so the per-process memo of
 * the blocked regions never answers one fixture from another.
 */
import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { Prisma } from '@prisma/client';
import * as devalue from 'devalue';
import superjson from 'superjson';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import type * as FliptClient from '~/server/flipt/client';

type Statement = {
  name: string;
  sql: string;
  args: unknown[];
  columns: string[];
  rows: unknown[][];
  error?: string;
};
type Fixture = {
  name: string;
  viewer: { id: number };
  features: { mysteryBox: boolean; userMenuV2: boolean; canViewNsfw: boolean };
  request: { host: string; headers: Record<string, string>; input: string };
  levels: number;
  notifications: {
    body: string;
    attempts: { status: number; body: string }[];
    used: number;
  };
  prisma: {
    keyValue?: { args: unknown; row: { value: unknown } | null };
    itemDefinition?: { ids: number[]; rows: { id: number; params: unknown }[] };
  };
  statements: Statement[];
  expect: { degraded: string[]; superjsonBody: string; devalueBody: string };
};

const dir = path.resolve(__dirname, '../../../../apps/feed-go/testdata/golden/check-notifications');
const fixtures: Fixture[] = readdirSync(dir)
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((f) => JSON.parse(readFileSync(path.join(dir, f), 'utf8')));

const ENDPOINT = 'http://127.0.0.1:9';
const TOKEN = 'golden-notifications-token';
const KYSELY_FLAG = 'kysely-hot-reads-7';

const state = vi.hoisted(() => {
  // The shared notifications client reads these at each call (the test setup deletes them): a
  // loopback endpoint, which the client allows in tests, answered by the fetch fake below.
  process.env.NOTIFICATIONS_ENDPOINT = 'http://127.0.0.1:9';
  process.env.NOTIFICATIONS_TOKEN = 'golden-notifications-token';
  return {
    fixture: null as unknown as Fixture,
    used: {} as Record<string, number>,
    failures: [] as string[],
    flags: [] as string[],
    fetches: [] as { url: string; method?: string; body?: unknown; auth?: string }[],
  };
});

// The REAL shared notifications client (setup.ts stubs it for every file): its only fake is fetch,
// below, at the loopback endpoint above. vi.unmock drops setup.ts's stub, so no own module is mocked here.
vi.unmock('~/server/notifications/client');

vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: vi.fn(async (flag: string) => {
    state.flags.push(flag);
    return flag === KYSELY_FLAG;
  }),
}));

/** feed-go's normalisation (checknotifications.NormalizeSQL): every whitespace character dropped. */
const normalize = (sql: string) => sql.replace(/[ \t\r\n]/g, '');

/** Answers a statement from the fixture, after checking its text and arguments. */
const answer = vi.hoisted(() => async (strings: readonly string[], ...values: unknown[]) => {
  const sql = strings.reduce((acc, piece, i) => acc + (i ? `$${i}` : '') + piece, '');
  return respond(sql, values);
});
const refuseWrite = vi.hoisted(() => async (strings: readonly string[]) => {
  state.failures.push(`a statement sent to the primary:\n${strings.join('$')}`);
  return [];
});

function respond(sql: string, values: unknown[]) {
  const st = state.fixture.statements.find((s) => normalize(s.sql) === normalize(sql));
  if (!st) {
    state.failures.push(`a statement the fixture does not hold:\n${sql}`);
    return [];
  }
  state.used[st.name] = (state.used[st.name] ?? 0) + 1;
  if (JSON.stringify(values) !== JSON.stringify(st.args))
    state.failures.push(
      `${st.name} args ${JSON.stringify(values)}, fixture ${JSON.stringify(st.args)}`
    );
  if (st.error) throw new Error(st.error);
  return st.rows.map((row) => Object.fromEntries(st.columns.map((c, i) => [c, row[i]])));
}

vi.mock('~/server/db/kyselyDb.lazy', async () =>
  (await import('~/test-utils/kysely-raw-fake')).fakeKyselyDbLazy(answer, refuseWrite)
);

vi.useFakeTimers({ toFake: ['Date'] });
const { checkUserNotificationsHandler } = await import('~/server/controllers/user.controller');

const fetchFake = vi.fn(async (url: string | URL, init?: RequestInit) => {
  const i = state.fetches.length;
  const headers = (init?.headers ?? {}) as Record<string, string>;
  state.fetches.push({
    url: String(url),
    method: init?.method,
    body: init?.body,
    auth: headers.authorization,
  });
  const attempt = state.fixture.notifications.attempts[i];
  if (!attempt) {
    state.failures.push(`count attempt ${i + 1}: the fixture holds ${i}`);
    return new Response('', { status: 418 });
  }
  return new Response(attempt.body, { status: attempt.status });
});

beforeAll(() => {
  vi.stubGlobal('fetch', fetchFake);
});
afterAll(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  delete process.env.NOTIFICATIONS_ENDPOINT;
  delete process.env.NOTIFICATIONS_TOKEN;
});

beforeEach(() => {
  state.used = {};
  state.failures = [];
  state.flags = [];
  state.fetches = [];
  redisMock.sysRedis.get.mockResolvedValue(null);
  dbMock.dbRead.$queryRaw.mockReset().mockImplementation((async (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => {
    const q = Prisma.sql(strings, ...(values as never[]));
    return respond(q.text, q.values);
  }) as never);
  dbMock.dbRead.keyValue.findUnique.mockReset().mockImplementation((async (args: unknown) => {
    const kv = state.fixture.prisma.keyValue;
    state.used.keyValue = (state.used.keyValue ?? 0) + 1;
    if (!kv) {
      state.failures.push('the blocked regions were read; the fixture holds no read');
      return null;
    }
    if (JSON.stringify(args) !== JSON.stringify(kv.args))
      state.failures.push(
        `keyValue args ${JSON.stringify(args)}, fixture ${JSON.stringify(kv.args)}`
      );
    return kv.row;
  }) as never);
  dbMock.dbRead.itemDefinition.findMany.mockReset().mockImplementation((async (args: {
    where: { id: { in: number[] } };
    orderBy: unknown;
  }) => {
    const def = state.fixture.prisma.itemDefinition;
    state.used.itemDefinition = (state.used.itemDefinition ?? 0) + 1;
    if (!def) {
      state.failures.push('the box definitions were read; the fixture holds no read');
      return [];
    }
    if (
      JSON.stringify(args.where) !== JSON.stringify({ id: { in: def.ids } }) ||
      JSON.stringify(args.orderBy) !== JSON.stringify({ id: 'asc' })
    )
      state.failures.push(`itemDefinition args ${JSON.stringify(args)}, fixture ids ${def.ids}`);
    return def.rows;
  }) as never);
});

describe('feed-go check-notifications golden: the handler over each fixture', () => {
  it('finds the fixtures: retried and degraded counts, boxes, blocked lists, failing reads', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(8);
    expect(fixtures.filter((f) => f.notifications.used > 1).length).toBeGreaterThanOrEqual(3);
    expect(fixtures.filter((f) => f.prisma.itemDefinition).length).toBeGreaterThanOrEqual(1);
    expect(fixtures.filter((f) => f.prisma.keyValue?.row).length).toBeGreaterThanOrEqual(4);
    expect(
      fixtures.flatMap((f) => f.statements).filter((s) => s.error).length
    ).toBeGreaterThanOrEqual(4);
  });

  fixtures.forEach((fixture, i) => {
    it(`${fixture.name}: Node's calls and answer`, async () => {
      state.fixture = fixture;
      vi.setSystemTime(new Date(Date.UTC(2026, 11, 5) + i * 3_600_000));
      const ctx = {
        user: { id: fixture.viewer.id, isModerator: false },
        features: { ...fixture.features, isGreen: !fixture.features.canViewNsfw },
        req: { headers: { host: fixture.request.host, ...fixture.request.headers } },
      };
      const result = await checkUserNotificationsHandler({ ctx: ctx as never });

      expect(state.failures).toEqual([]);
      const want: Record<string, number> = {};
      for (const s of fixture.statements) want[s.name] = (want[s.name] ?? 0) + 1;
      if (fixture.prisma.keyValue) want.keyValue = 1;
      if (fixture.prisma.itemDefinition) want.itemDefinition = 1;
      expect(state.used).toEqual(want);
      if (state.used.held) expect(state.flags).toContain(KYSELY_FLAG);
      expect(state.fetches).toEqual(
        Array.from({ length: fixture.notifications.used }, () => ({
          url: `${ENDPOINT}/notifications/count`,
          method: 'POST',
          body: fixture.notifications.body,
          auth: `Bearer ${TOKEN}`,
        }))
      );
      expect(JSON.stringify({ result: { data: superjson.serialize(result) } })).toBe(
        fixture.expect.superjsonBody
      );
      expect(JSON.stringify({ result: { data: devalue.stringify(result) } })).toBe(
        fixture.expect.devalueBody
      );
    });
  });
});
