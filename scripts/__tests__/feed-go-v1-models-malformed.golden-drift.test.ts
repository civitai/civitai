import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { searchParamsToUrlQuery } from 'next/dist/shared/lib/router/utils/querystring';
import { modelsEndpointSchema } from '~/server/schema/model.schema';
import { keysetCursorSchema } from '~/server/schema/base.schema';
import { getCursorClauses } from '~/server/utils/pagination-helpers';

// The Go feed service answers `/api/v1/models` queries and cursors the app refuses with the app's own
// 400 (FEED_GO_V1_MODELS_ANSWER_MALFORMED, _ANSWER_CURSOR: apps/feed-go/internal/v1models/malformed.go),
// and its tests hold it to the verdicts and bodies committed in v1-models-malformed/status.json. Go also
// carries what each schema key refuses and parseCursor's bounds, which nothing regenerates. This test
// re-judges every committed case with today's schema and parseCursor: a schema or cursor change that
// moves any verdict or body fails here, so the golden is regenerated
// (`TZ=UTC node --import tsx apps/feed-go/testdata/golden/gen-v1-models-malformed.mjs`) and the Go
// tests then judge feed-go against the new verdicts.

const GOLDEN = join(
  process.cwd(),
  'apps/feed-go/testdata/golden/v1-models-malformed/status.json'
);

// The ORDER BY of each sort on getModelsRaw's ModelMetric path, as the generator uses them.
const orderBys: Record<string, string> = {
  'Highest Rated': 'mm."thumbsUpCount" DESC, mm."downloadCount" DESC, mm."modelId"',
  Newest: 'mm."lastVersionAt" DESC NULLS LAST, mm."modelId" DESC',
  Oldest: 'mm."lastVersionAt" ASC, mm."modelId"',
  Hot: 'mm."hotScore" DESC, mm."modelId"',
};

type Golden = {
  queries: { query: string; status: 400 | 'accepted'; body?: string }[];
  cursors: { sort: string; cursor: string; status: 400 | 'accepted'; body?: string }[];
};

const golden = JSON.parse(readFileSync(GOLDEN, 'utf8')) as Golden;

describe('apps/feed-go v1-models-malformed/status.json', () => {
  it('holds the cases the Go tests read', () => {
    expect(golden.queries.length).toBeGreaterThanOrEqual(120);
    expect(golden.cursors.length).toBeGreaterThanOrEqual(30);
  });

  it('judges every query as modelsEndpointSchema does today', () => {
    for (const c of golden.queries) {
      const r = modelsEndpointSchema.safeParse(
        searchParamsToUrlQuery(new URLSearchParams(c.query))
      );
      const now = r.success
        ? { status: 'accepted' }
        : { status: 400, body: JSON.stringify({ error: r.error }) };
      expect({ query: c.query, ...now }).toEqual({
        query: c.query,
        status: c.status,
        ...(c.body !== undefined ? { body: c.body } : {}),
      });
    }
  });

  it('judges every cursor as getCursorClauses does today', () => {
    for (const c of golden.cursors) {
      let now: { status: 400 | 'accepted'; body?: string } = { status: 'accepted' };
      try {
        getCursorClauses(orderBys[c.sort], keysetCursorSchema.parse(c.cursor));
      } catch (e) {
        if ((e as { code?: string })?.code !== 'BAD_REQUEST') throw e;
        now = { status: 400, body: JSON.stringify({ message: (e as Error).message }) };
      }
      expect({ sort: c.sort, cursor: c.cursor, ...now }).toEqual({
        sort: c.sort,
        cursor: c.cursor,
        status: c.status,
        ...(c.body !== undefined ? { body: c.body } : {}),
      });
    }
  });
});
