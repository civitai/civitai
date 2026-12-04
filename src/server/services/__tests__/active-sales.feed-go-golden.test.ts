import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { Prisma } from '@prisma/client';
import * as devalue from 'devalue';
import superjson from 'superjson';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { getActiveSalesSchema } from '~/server/schema/model-sale.schema';
import { getActiveSalesForModels } from '~/server/services/paid-access.service';

/**
 * The feed-go port of `model.getActiveSales` (apps/feed-go, DESIGN.md §27) is held to the fixtures in
 * apps/feed-go/testdata/golden/active-sales: the cache entries the service reads, the lookup statement it
 * sends for the ids those entries do not answer, and the answer it gives at the fixture's instant. Those
 * fixtures are written by gen-active-sales.mjs from TRANSCRIPTIONS of this service; this test runs the
 * real service (the router's input schema, getActiveSalesForModels, its createCachedObject and
 * querySalesForModels) over the same entries and rows, so a transcription that drifts from the code fails
 * here, and feed-go's own golden test (internal/server/activesales_golden_test.go) holds the port to the
 * same fixtures.
 *
 * What is faked: the process boundaries only. The cache cluster (the shared mock: the fixture's entries
 * answer the packed MGET, a key the fixture does not hold is absent) and the replica (the lookup answered
 * from the fixture's rows after its text and arguments are checked). The clock is the fixture's instant.
 */

type Statement = {
  name: string;
  sql: string;
  args: unknown[];
  rows: Array<{
    modelId: number;
    saleId: number;
    ownerId: number;
    terms: string;
    startsAt: string;
    endsAt: string;
    discountType: string;
    discountAmount: number;
  }>;
};
type Fixture = {
  name: string;
  now: string;
  request: { input: string };
  redis: Record<string, { value: Record<string, unknown> }>;
  expect: { statements: Statement[]; superjsonBody: string; devalueBody: string };
};

const dir = path.resolve(__dirname, '../../../../apps/feed-go/testdata/golden/active-sales');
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

const state = { fixture: null as unknown as Fixture, used: 0, failures: [] as string[] };

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterAll(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  state.used = 0;
  state.failures = [];
  redisMock.redis.packed.mGet.mockImplementation(async (keys: string[]) =>
    keys.map((key) => {
      const entry = state.fixture.redis[key];
      return entry ? revive(entry.value) : null;
    })
  );
  dbMock.dbRead.$queryRaw.mockReset().mockImplementation((async (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => {
    const q = Prisma.sql(strings, ...(values as never[]));
    const st = state.fixture.expect.statements.find((s) => s.sql === q.text);
    if (!st) {
      state.failures.push(`a statement the fixture does not hold:\n${q.text}`);
      return [];
    }
    state.used++;
    if (JSON.stringify(q.values) !== JSON.stringify(st.args))
      state.failures.push(
        `lookup args ${JSON.stringify(q.values)}, fixture ${JSON.stringify(st.args)}`
      );
    // As Prisma hands $queryRaw rows back: jsonb parsed, timestamps as Dates.
    return st.rows.map((r) => ({
      ...r,
      terms: JSON.parse(r.terms),
      startsAt: new Date(r.startsAt),
      endsAt: new Date(r.endsAt),
    }));
  }) as never);
});

describe('feed-go active-sales golden: the service over each fixture', () => {
  it('finds the fixtures, with entries and lookups between them', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(5);
    expect(fixtures.flatMap((f) => f.expect.statements).length).toBeGreaterThanOrEqual(3);
    expect(fixtures.flatMap((f) => Object.keys(f.redis)).length).toBeGreaterThanOrEqual(5);
  });

  for (const fixture of fixtures) {
    it(`${fixture.name}: Node's lookup and answer`, async () => {
      state.fixture = fixture;
      vi.setSystemTime(new Date(fixture.now));
      const input = getActiveSalesSchema.parse(JSON.parse(fixture.request.input).json);
      const result = await getActiveSalesForModels(input.ids);
      expect(state.failures).toEqual([]);
      expect(state.used).toBe(fixture.expect.statements.length);
      expect(JSON.stringify({ result: { data: superjson.serialize(result) } })).toBe(
        fixture.expect.superjsonBody
      );
      expect(JSON.stringify({ result: { data: devalue.stringify(result) } })).toBe(
        fixture.expect.devalueBody
      );
    });
  }
});
