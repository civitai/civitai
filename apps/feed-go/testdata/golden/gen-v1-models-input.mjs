// Generates v1-models-input/: how the app's `/api/v1/models` route reads a query its schema has to
// judge, captured from the real stack rather than transcribed: Next's own req.query (URLSearchParams
// collected by searchParamsToUrlQuery, as the pages router builds it: a repeated key becomes an
// array), the repo's modelsEndpointSchema (src/server/schema/model.schema.ts) and zod, and the
// handler's own 400 write (`res.status(400).json({ error: parsedParams.error })`: JSON.stringify of
// the ZodError). A query the schema accepts records the parsed input (its JSON), and, for a text
// query with a cursor, the search offset resolveModelSearchIds reads it as
// (src/server/services/model-search.service.ts: `cursor && Number.isFinite(Number(cursor)) ?
// Math.max(0, Number(cursor)) : 0`).
//
//   TZ=UTC node --import tsx apps/feed-go/testdata/golden/gen-v1-models-input.mjs   # from the repo root
//
// Needs the repo's node_modules (from a worktree without one, symlink the clone's in for the run).
// The Go side (internal/v1models/issues_test.go) compares feed-go's reading of each query with these.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importDep } from './pack.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = process.cwd();
const repo = async (path) => {
  const m = await import(join(REPO, path));
  return { ...(m.default ?? {}), ...m };
};
const { searchParamsToUrlQuery } = await importDep(
  'next/dist/shared/lib/router/utils/querystring.js'
);
const { modelsEndpointSchema } = await repo('src/server/schema/model.schema.ts');

// Each query string as the client sends it (after the `?`).
const queries = [
  // An enum the schema rejects (period, periodMode; types and status as one string; an
  // allowCommercialUse element): its 400, one issue per such key, in shape order.
  'period=Foo',
  'period=day',
  'period=',
  'periodMode=x',
  'periodMode=Stats',
  'types=Foo',
  'types=lora',
  'types=',
  'types=LORA&types=Foo',
  'types=LORA&types=Checkpoint',
  'status=Foo',
  'status=published',
  'allowCommercialUse=Foo',
  'allowCommercialUse=Sell&allowCommercialUse=Foo&allowCommercialUse=Bar',
  'allowCommercialUse=',
  'allowCommercialUse=Sell&allowCommercialUse=',
  // A sort outside ModelSort, and Recently Added (the schema accepts it; getModelsRaw refuses it).
  'sort=Foo',
  'sort=newest',
  'sort=',
  'sort=Most+Downloaded',
  'sort=Recently+Added',
  // A booleanString the schema rejects: case-insensitive, never trimmed.
  'nsfw=maybe',
  'nsfw=',
  'primaryFileOnly=x',
  'earlyAccess=2',
  'archived=%20true',
  'nsfw=d%C4%B0sabled',
  'nsfw=TRUE&archived=No',
  'paidAccess=maybe',
  'supportsGeneration=maybe',
  // An ids part (or element) Number() reads as NaN: one issue per such part, at its index.
  'ids=a',
  'ids=1,a',
  'ids=1&ids=a',
  'ids=a,b,3',
  'ids=%201%20,2',
  'ids=1,,2',
  'ids=1e3',
  'ids=0x10',
  'ids=-1',
  'ids=1.5',
  'ids=Infinity',
  'ids=1&ids=%205',
  'ids=abc%C3%A9',
  // A repeated text query: the schema's string refuses the array.
  'query=a&query=b',
  'query=&query=x',
  // Several kinds at once: one issue each, in shape order.
  'period=Foo&sort=Bar&nsfw=x&ids=a',
  'query=cat&query=dog&sort=Foo&types=x',
  'sort=Foo&limit=1&limit=2',
  'sort=Foo&tagname=x',
  'sort=Foo&page=11&limit=100',
  'sort=Foo&__proto__=x',
  // Text queries with a cursor: the search offset the handler reads.
  'query=cat&cursor=abc',
  'query=cat&cursor=-5',
  'query=cat&cursor=12',
  'query=cat&cursor=1.5',
  'query=cat&cursor=1e2',
  'query=cat&cursor=2026-01-01T00:00:00.000Z',
];

const cases = [];
for (const query of queries) {
  const reqQuery = searchParamsToUrlQuery(new URLSearchParams(query));
  const r = modelsEndpointSchema.safeParse(reqQuery);
  if (!r.success) {
    cases.push({ query, status: 400, body: JSON.stringify({ error: r.error }) });
    continue;
  }
  const c = { query, status: 'accepted', parsed: r.data };
  const { query: text, cursor } = r.data;
  if (text && cursor !== undefined) {
    // String(cursor): a Date the cursor schema made of it is read as its time value by Number().
    c.textOffset = cursor && Number.isFinite(Number(cursor)) ? Math.max(0, Number(cursor)) : 0;
  }
  cases.push(c);
}
const out = {
  description:
    "GET /api/v1/models queries judged by the app's modelsEndpointSchema over Next's req.query: the route's 400 body, or the parsed input (and a text query's search offset).",
  cases,
};
mkdirSync(join(HERE, 'v1-models-input'), { recursive: true });
writeFileSync(join(HERE, 'v1-models-input', 'schema.json'), JSON.stringify(out, null, 2) + '\n');
console.log('wrote', cases.length, 'cases');
