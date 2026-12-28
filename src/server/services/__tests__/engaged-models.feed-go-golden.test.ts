import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import * as devalue from 'devalue';
import superjson from 'superjson';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as KyselyDb from '~/server/db/kyselyDb';
import { getEngagedModelsByIdsSchema } from '~/server/schema/user.schema';

/**
 * The feed-go port of `user.getEngagedModelsByIds` (apps/feed-go, DESIGN.md §33) is held to the fixtures
 * in apps/feed-go/testdata/golden/engaged-models: the two statements the service sends and the answer it
 * gives for the rows the replica holds. Those fixtures are written by gen-engaged-models.mjs from
 * TRANSCRIPTIONS of this service; this test runs the real service (the router's input schema,
 * getUserEngagedModelsByIds, the real listModelEngagements and getResourceReviewsByUserId with their
 * real Kysely query builders) over the same rows, so a transcription that drifts from the code fails
 * here, and feed-go's own golden test (internal/server/engagedmodels_golden_test.go) holds the port to
 * the same fixtures. The handler (getUserEngagedModelsByIdsHandler) only passes `ctx.user.id` and the
 * input's `modelIds` to this service.
 *
 * What is faked: the process boundary only. The replica under kyselyRead answers a statement from the
 * fixture's rows after its compiled text and arguments are checked.
 */

type Statement = {
  name: string;
  sql: string;
  args: unknown[];
  rows: Record<string, unknown>[];
};
type Fixture = {
  name: string;
  userId: number;
  request: { input: string };
  expect: { statements: Statement[]; superjsonBody: string; devalueBody: string };
};

const dir = path.resolve(__dirname, '../../../../apps/feed-go/testdata/golden/engaged-models');
const fixtures: Fixture[] = readdirSync(dir)
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(readFileSync(path.join(dir, f), 'utf8')));

const state = vi.hoisted(() => ({
  fixture: null as unknown as {
    expect: { statements: { name: string; sql: string; args: unknown[]; rows: unknown[] }[] };
  },
  used: [] as string[],
  failures: [] as string[],
}));

// kyselyRead is the real Kysely client over a connection that answers from the fixture.
vi.mock('~/server/db/kyselyDb', async (importOriginal) => {
  const { pgliteKysely } = await import('~/__tests__/pglite-kysely');
  const fake = {
    query: async (sql: string, params: unknown[]) => {
      const st = state.fixture.expect.statements.find((s) => s.sql === sql);
      if (!st) {
        state.failures.push(`a statement the fixture does not hold:\n${sql}`);
        return { rows: [], affectedRows: 0 };
      }
      state.used.push(st.name);
      if (JSON.stringify(params) !== JSON.stringify(st.args))
        state.failures.push(
          `${st.name} args ${JSON.stringify(params)}, fixture ${JSON.stringify(st.args)}`
        );
      return { rows: st.rows, affectedRows: 0 };
    },
  };
  return {
    ...(await importOriginal<typeof KyselyDb>()),
    kyselyRead: pgliteKysely(() => fake as never),
  };
});
import { getUserEngagedModelsByIds } from '~/server/services/user.service';

beforeEach(() => {
  state.used = [];
  state.failures = [];
});

describe('feed-go engaged-models golden: the service over each fixture', () => {
  it('finds the fixtures, with rows of both statements between them', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(5);
    const rows = (name: string) =>
      fixtures
        .flatMap((f) => f.expect.statements.filter((s) => s.name === name))
        .flatMap((s) => s.rows);
    expect(rows('engagements').length).toBeGreaterThanOrEqual(5);
    expect(rows('reviews').length).toBeGreaterThanOrEqual(3);
  });

  for (const fixture of fixtures) {
    it(`${fixture.name}: Node's statements and answer`, async () => {
      state.fixture = fixture;
      const input = getEngagedModelsByIdsSchema.parse(JSON.parse(fixture.request.input).json);
      const result = await getUserEngagedModelsByIds({
        id: fixture.userId,
        modelIds: input.modelIds,
      });
      expect(state.failures).toEqual([]);
      expect([...state.used].sort()).toEqual(fixture.expect.statements.map((s) => s.name).sort());
      expect(JSON.stringify({ result: { data: superjson.serialize(result) } })).toBe(
        fixture.expect.superjsonBody
      );
      expect(JSON.stringify({ result: { data: devalue.stringify(result) } })).toBe(
        fixture.expect.devalueBody
      );
    });
  }
});
