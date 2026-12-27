// Generates v1-models-malformed/: whether the app's `/api/v1/models` route certainly refuses a query or
// a cursor, captured from the real stack rather than transcribed (FEED_GO_V1_MODELS_ANSWER_MALFORMED,
// _ANSWER_CURSOR; internal/v1models/malformed.go):
//
//   - queries: Next's own req.query (URLSearchParams collected by searchParamsToUrlQuery) judged by
//     the repo's modelsEndpointSchema: 400 (the handler's `res.status(400)`) or accepted;
//   - cursors: getCursorClauses (src/server/utils/pagination-helpers.ts) over the ORDER BY getModelsRaw
//     builds for a sort (src/server/services/model.service.ts, the ModelMetric path), with the cursor
//     keysetCursorSchema made of the string: 400 (parseCursor's throwBadRequestError, the TRPCError
//     handleEndpointError writes) or accepted. The schema's transform is applied first, as the route's
//     safeParse applies it.
//
//   TZ=UTC node --import tsx apps/feed-go/testdata/golden/gen-v1-models-malformed.mjs   # from the repo root
//
// Needs the repo's node_modules (from a worktree without one, symlink the clone's in for the run).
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
const { keysetCursorSchema } = await repo('src/server/schema/base.schema.ts');
const { getCursorClauses } = await repo('src/server/utils/pagination-helpers.ts');

// Each query string as the client sends it (after the `?`).
const queries = [
  // Keys no query-string value passes (z.number, z.boolean, z.array(z.number)).
  'browsingLevel=31',
  'browsingLevel=',
  'browsingLevel=1&browsingLevel=2',
  'collectionId=18945921',
  'collectionTagId=3',
  'allowNoCredit=true',
  'allowDerivatives=false',
  'allowDifferentLicense=1',
  'pending=true',
  'disablePoi=false',
  'disableMinor=true',
  'isFeatured=true',
  'poiOnly=true',
  'minorOnly=true',
  'downloadDisabled=true',
  'excludedModelIds=1',
  'excludedUserIds=1&excludedUserIds=2',
  'excludedTagIds=5',
  'excludedImageIds=',
  // A repeated scalar key.
  'limit=1&limit=2',
  'page=1&page=2',
  'rating=1&rating=2',
  'cursor=1&cursor=2',
  'tag=assets&tag=tool',
  'tagname=a&tagname=b',
  'user=a&user=b',
  'username=a&username=b',
  'sort=Newest&sort=Newest',
  'period=Year&period=Month',
  'periodMode=stats&periodMode=stats',
  'checkpointType=Trained&checkpointType=Merge',
  'availability=Public&availability=Public',
  'nsfw=true&nsfw=false',
  'hidePaid=true&hidePaid=true',
  'onSale=1&onSale=0',
  'favorites=true&favorites=true',
  // limit, page and rating: Number() outside the schema.
  'limit=200',
  'limit=101',
  'limit=99999999999',
  'limit=None',
  'limit=1%22',
  'limit=100%26types%3DLORA',
  'limit=-5',
  'page=0',
  'page=00',
  'page=',
  'page=-1',
  'page=abc',
  'rating=Mature',
  'rating=all',
  // Enum values outside their enum.
  'checkpointType=BOGUS',
  'checkpointType=',
  'availability=Bogus',
  'availability=',
  'types=LoRA&types=Checkpoint',
  'types=Checkpoint&types=LoRA',
  'status=Published&status=Foo',
  'types=Foo&types=LORA&types=Bar',
  'status=Foo&status=Bar&status=Published',
  'types=LORA&types=Foo&status=Foo&status=Draft',
  'sort=Downloads',
  'period=week',
  // A lone value of an array-of-enum key, and a bad element of a repeated one.
  'fileFormats=SafeTensor',
  'fileFormats=Pt&fileFormats=Pt',
  'collectionItemStatus=ACCEPTED',
  'collectionItemStatus=ACCEPTED&collectionItemStatus=FOO',
  // NaN ids and modelVersionIds parts.
  'modelVersionIds=abc',
  'modelVersionIds=1,x',
  'ids=1,b',
  // booleanString strings it refuses.
  'hidePaid=maybe',
  'onSale=yes2',
  'needsReview=x',
  'fromPlatform=nope',
  'newCreators=2',
  // Number() spellings: Infinity, exponents, hex, whitespace.
  'limit=Infinity',
  'rating=Infinity',
  'rating=-Infinity',
  'page=Infinity',
  'limit=1e3',
  'limit=0x10',
  'limit=%201%20',
  'page=0x0',
  'rating=0b2',
  // Several issues at once, in and out of shape order, with keys outside the schema.
  'nsfw=true&browsingLevel=1&limit=200&sortBy=Newest',
  'limit=200&browsingLevel=1',
  'excludedTagIds=1&excludedTagIds=x&ids=a,2,b&page=0',
  'types=LORA&types=Foo&browsingLevel=1',
  'hidePaid=maybe&onSale=1&period=Foo',
  'modelVersionIds=1&modelVersionIds=x&fileFormats=Pt&fileFormats=GGUF&fileFormats=Nope',
  'allowCommercialUse=Sell&allowCommercialUse=Nope&collectionId=3',
  'cursor=1&cursor=2&limit=1&limit=2&tag=a&tag=b',
  'hidePaid=%20true&browsingLevel=1',
  // Refused keys next to other issues and other keys: still 400.
  'browsingLevel=1&types=LoRA',
  'browsingLevel=31&limit=50&nsfw=true&sort=Newest',
  'browsingLevel=1&query=cat&page=2',
  'browsingLevel=1&page=20&limit=100',
  // Accepted: nothing here is refused (the negative controls).
  'limit=',
  'limit=0',
  'limit=100',
  'limit=1.5',
  'limit=-0',
  'limit=1e2',
  'page=1.5',
  'rating=',
  'rating=5',
  'rating=-3',
  'rating=1.5',
  'checkpointType=Trained',
  'availability=Public',
  'availability=EarlyAccess',
  'fileFormats=GGUF&fileFormats=GGUF',
  'fileFormats=SafeTensor&fileFormats=Core%20ML',
  'collectionItemStatus=ACCEPTED&collectionItemStatus=REVIEW',
  'modelVersionIds=1,2',
  'modelVersionIds=1,,2',
  'modelVersionIds=1&modelVersionIds=2',
  'hidePaid=TRUE',
  'hidePaid=Enabled',
  'onSale=0',
  'user=konflikti',
  'tag=character',
  'username=x&tagname=y',
  'baseModels=SDXL%201.0&baseModels=Pony',
  'allowCommercialUse=',
  'cursor=abc',
  'query=cat&cursor=x',
];

// The ORDER BY of each sort on getModelsRaw's ModelMetric path (pAlias `mm`).
const orderBys = {
  'Highest Rated': 'mm."thumbsUpCount" DESC, mm."downloadCount" DESC, mm."modelId"',
  Newest: 'mm."lastVersionAt" DESC NULLS LAST, mm."modelId" DESC',
  Oldest: 'mm."lastVersionAt" ASC, mm."modelId"',
  Hot: 'mm."hotScore" DESC, mm."modelId"',
};

// [sort, cursor] as the client sends the cursor (decoded).
const cursors = [
  // A token count other than the sort's.
  ['Highest Rated', '21'],
  ['Highest Rated', '5|6'],
  ['Newest', 'x'],
  ['Newest', '1682|144|2837704'],
  ['Highest Rated', '2026-11-30 20:54:41.633|3069935'],
  ['Highest Rated', '158%7C1979%7C154425'],
  // keysetCursorSchema's Date: a scalar for a multi-field sort.
  ['Newest', '2026-01-01T00:00:00.000Z'],
  ['Highest Rated', '2026-13-45T00:00:00.000Z'],
  // A numeric token parseInt reads as NaN, or outside 0 .. INT4_MAX.
  ['Newest', 'abc|5'],
  ['Newest', '|1482036'],
  ['Highest Rated', '1|x|3'],
  ['Newest', '5|99999999999'],
  ['Newest', '5|-7'],
  ['Highest Rated', '1|2|2147483648'],
  ['Newest', '2026-09-01 00:00:00.000|9999999999'],
  ['Newest', '0-|abc'],
  ['Highest Rated', '%2B|2|3'],
  // Accepted: nothing here is refused (the negative controls).
  ['Newest', '2025-09-24 16:17:30.496|1985809'],
  ['Highest Rated', '196|2970|2989135'],
  ['Highest Rated', ' 5|6|7'],
  ['Highest Rated', '+5|6|7'],
  ['Highest Rated', '5abc|6|7'],
  ['Newest', '-0|5'],
  ['Highest Rated', '1|2|2147483647'],
  ['Oldest', '2026-01-01 00:00:00|7'],
  ['Hot', '12|7'],
  ['Highest Rated', ' 5|6|7'],
  ['Newest', '0-|5'],
  // The message names the first token that throws, quoted.
  ['Highest Rated', '5|x"y|abc'],
  ['Highest Rated', 'a\\b|1|2'],
  ['Newest', '2026-01-01 00:00:00.000|-0'],
  ['Newest', '2026-01-01 00:00:00.000|-1'],
  ['Highest Rated', '1|00002147483648|3'],
  ['Highest Rated', '1|2147483647abc|3'],
];

const cases = [];
for (const query of queries) {
  const reqQuery = searchParamsToUrlQuery(new URLSearchParams(query));
  const r = modelsEndpointSchema.safeParse(reqQuery);
  // The handler's own write: `res.status(400).json({ error: parsedParams.error })`.
  cases.push(
    r.success
      ? { query, status: 'accepted' }
      : { query, status: 400, body: JSON.stringify({ error: r.error }) }
  );
}
const cursorCases = [];
for (const [sort, raw] of cursors) {
  const c = { sort, cursor: raw, status: 'accepted' };
  try {
    getCursorClauses(orderBys[sort], keysetCursorSchema.parse(raw));
  } catch (e) {
    if (e?.code !== 'BAD_REQUEST') throw e;
    // handleEndpointError's write of a TRPCError whose message is not JSON: `{ message }`.
    c.status = 400;
    c.body = JSON.stringify({ message: e.message });
  }
  cursorCases.push(c);
}
const out = {
  description:
    "GET /api/v1/models queries judged by the app's modelsEndpointSchema over Next's req.query, and database-path cursors judged by getCursorClauses: 400 or accepted.",
  queries: cases,
  cursors: cursorCases,
};
mkdirSync(join(HERE, 'v1-models-malformed'), { recursive: true });
writeFileSync(join(HERE, 'v1-models-malformed', 'status.json'), JSON.stringify(out, null, 2) + '\n');
console.log('wrote', cases.length, 'queries,', cursorCases.length, 'cursors');
