import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { Prisma } from '@prisma/client';
import * as devalue from 'devalue';
import superjson from 'superjson';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';

/**
 * The feed-go port of `modelVersion.donationGoal` (apps/feed-go, DESIGN.md §34) is held to the fixtures
 * in apps/feed-go/testdata/golden/donation-goal: the cache entries the path reads, the rows each of its
 * reads answers with, the lookup statements the public donation-goal cache sends for an id it does not
 * hold, and the answer a signed-in viewer who neither owns the model nor moderates gets at the fixture's
 * instant. Those fixtures are written by gen-donation-goal.mjs from TRANSCRIPTIONS of this path; this test
 * runs the real one (the router's input schema, the handler's visibility gate getViewableModelVersionIds,
 * then modelVersionDonationGoal with its createCachedObject, publicDonationGoalsLookupFn, getPaidAccess and
 * the creator opt-out) over the same entries and rows, so a transcription that drifts from the code fails
 * here, and feed-go's own golden test (internal/server/donationgoal_golden_test.go) holds the port to the
 * same fixtures.
 *
 * What is faked: the process boundaries only. The cache cluster (the shared mock: the fixture's entries
 * answer the packed MGETs, a key the fixture does not hold is absent), the replica (the Kysely pool and
 * the Prisma reads answered from the fixture's rows; the Kysely and `$queryRaw` statements checked for
 * text and arguments first), Flipt (kysely-hot-reads-8 off: the owner row read through Prisma), and the
 * clock (the fixture's instant).
 */

type Statement = {
  name: string;
  client: 'kysely' | 'prisma';
  sql: string;
  args: unknown[];
  rows: Record<string, unknown>[];
};
type VisibilityRow = {
  id: number;
  status: string;
  publishedAt: string | null;
  availability: string;
  model: { userId: number; status: string; availability: string; poi: boolean };
};
type Fixture = {
  name: string;
  now: string;
  viewer: { id: number };
  request: { input: string };
  redis: Record<string, { value: unknown }>;
  rows: {
    visibility: VisibilityRow;
    paidAccess: Array<Record<string, unknown> & { entityId: number; endsAt: string | null }>;
    users: Array<{ id: number; settings: unknown }>;
  };
  expect: { statements: Statement[]; superjsonBody: string; devalueBody: string };
};

const dir = path.resolve(__dirname, '../../../../apps/feed-go/testdata/golden/donation-goal');
const fixtures: Fixture[] = readdirSync(dir)
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(readFileSync(path.join(dir, f), 'utf8')));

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

const state = vi.hoisted(() => ({
  fixture: null as unknown as Fixture,
  used: {} as Record<string, number>,
  failures: [] as string[],
}));

const kysely = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn() }));
vi.mock('~/server/db/kyselyDb.lazy', async () =>
  (await import('~/test-utils/kysely-raw-fake')).fakeKyselyDbLazy(kysely.read, kysely.write)
);
// kysely-hot-reads-8 picks only which client reads the version's owner row; off, Prisma reads it.
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: vi.fn(async () => false),
}));

const { getByIdSchema } = await import('~/server/schema/base.schema');
const { getViewableModelVersionIds } = await import(
  '~/server/services/model-version-visibility.service'
);
const { modelVersionDonationGoal } = await import('~/server/services/model-version.service');

/** Answers one lookup statement of `client` from the fixture, after checking its text and arguments. */
function answer(client: Statement['client'], sql: string, values: unknown[]) {
  const st = state.fixture.expect.statements.find((s) => s.client === client && s.sql === sql);
  if (!st) {
    state.failures.push(`a ${client} statement the fixture does not hold:\n${sql}`);
    return [];
  }
  state.used[st.name] = (state.used[st.name] ?? 0) + 1;
  if (JSON.stringify(values) !== JSON.stringify(st.args))
    state.failures.push(
      `${st.name} args ${JSON.stringify(values)}, fixture ${JSON.stringify(st.args)}`
    );
  // As pg hands the rows back: a timestamp as a Date.
  return st.rows.map((r) =>
    typeof r.createdAt === 'string' ? { ...r, createdAt: new Date(r.createdAt) } : r
  );
}

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterAll(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  state.used = {};
  state.failures = [];
  redisMock.redis.packed.mGet.mockImplementation(async (keys: string[]) =>
    keys.map((key) => (key in state.fixture.redis ? revive(state.fixture.redis[key].value) : null))
  );
  kysely.read
    .mockReset()
    .mockImplementation(async (strings: readonly string[], ...values: unknown[]) =>
      answer(
        'kysely',
        strings.reduce((acc, piece, i) => acc + (i ? `$${i}` : '') + piece, ''),
        values
      )
    );
  kysely.write.mockReset().mockImplementation(async () => {
    state.failures.push('a statement sent to the primary');
    return [];
  });
  dbMock.dbRead.$queryRaw.mockReset().mockImplementation((async (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => {
    const q = Prisma.sql(strings, ...(values as never[]));
    return answer('prisma', q.text, q.values);
  }) as never);
  // The visibility gate's read (one id: the replica unless a lag flag is set, and none is).
  dbMock.dbRead.modelVersion.findMany.mockReset().mockImplementation((async (args: {
    where: { id: { in: number[] } };
  }) => {
    const v = state.fixture.rows.visibility;
    if (!args.where.id.in.includes(v.id)) return [];
    return [{ ...v, publishedAt: v.publishedAt ? new Date(v.publishedAt) : null }];
  }) as never);
  // The service's own read of the version's owner (Prisma with kysely-hot-reads-8 off).
  dbMock.dbRead.modelVersion.findFirstOrThrow.mockReset().mockImplementation((async (args: {
    where: { id: number };
  }) => {
    const v = state.fixture.rows.visibility;
    if (args.where.id !== v.id) throw new Error(`owner read of ${args.where.id}`);
    return { id: v.id, modelId: 1, model: { userId: v.model.userId } };
  }) as never);
  // getPaidAccess's lookup for an id its cache does not hold.
  dbMock.dbRead.paidAccess.findMany
    .mockReset()
    .mockImplementation((async (args: { where: { entityId: { in: number[] } } }) =>
      state.fixture.rows.paidAccess
        .filter((r) => args.where.entityId.in.includes(r.entityId))
        .map((r) => ({ ...r, endsAt: r.endsAt ? new Date(r.endsAt) : null }))) as never);
  // The creator opt-out's settings read.
  dbMock.dbRead.user.findMany
    .mockReset()
    .mockImplementation((async (args: { where: { id: { in: number[] } } }) =>
      state.fixture.rows.users.filter((u) => args.where.id.in.includes(u.id))) as never);
});

describe('feed-go donation-goal golden: the real path over each fixture', () => {
  it('finds the fixtures, with cache hits, lookups and both answers between them', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(7);
    expect(fixtures.flatMap((f) => f.expect.statements).length).toBeGreaterThanOrEqual(5);
    expect(fixtures.filter((f) => f.expect.superjsonBody.includes('"createdAt"')).length).toBe(2);
  });

  for (const fixture of fixtures) {
    it(`${fixture.name}: Node's statements and answer`, async () => {
      state.fixture = fixture;
      vi.setSystemTime(new Date(fixture.now));
      const input = getByIdSchema.parse(JSON.parse(fixture.request.input).json);
      const viewer = { id: fixture.viewer.id, isModerator: false };
      // modelVersionDonationGoalHandler: the visibility gate, then the service with the viewer's id.
      expect((await getViewableModelVersionIds([input.id], viewer)).has(input.id)).toBe(true);
      const result = await modelVersionDonationGoal({
        id: input.id,
        userId: viewer.id,
        isModerator: false,
      });
      expect(state.failures).toEqual([]);
      expect(state.used).toEqual(
        Object.fromEntries(fixture.expect.statements.map((s) => [s.name, 1]))
      );
      expect(dbMock.dbWrite.modelVersion.findFirstOrThrow).not.toHaveBeenCalled();
      expect(JSON.stringify({ result: { data: superjson.serialize(result) } })).toBe(
        fixture.expect.superjsonBody
      );
      expect(JSON.stringify({ result: { data: devalue.stringify(result) } })).toBe(
        fixture.expect.devalueBody
      );
    });
  }
});
