// Generates v1-images-input/: how the app's `/api/v1/images` route reads a query its schema has to
// judge, captured from the real stack rather than transcribed: Next's own req.query (URLSearchParams
// collected by searchParamsToUrlQuery, as the pages router builds it: a repeated key becomes an
// array), the repo's imagesEndpointSchema (src/server/schema/images-endpoint.schema.ts) and zod, and
// the handler's own 400 write (`res.status(400).json({ error: reqParams.error })`: JSON.stringify of
// the ZodError). A query the schema accepts records the parsed input (its JSON) and, for nextPage,
// the repo's QS.stringify over `{ ...req.query, cursor }` (getNextPage).
//
//   TZ=UTC node --import tsx apps/feed-go/testdata/golden/gen-v1-images-input.mjs   # from the repo root
//
// Needs the repo's node_modules (from a worktree without one, symlink the clone's in for the run).
// The Go side (internal/feed/v1issues_test.go) compares feed-go's reading of each query with these.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { importDep } from './pack.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = process.cwd();
const repo = async (path) => {
  const m = await import(pathToFileURL(join(REPO, path)).href);
  return { ...(m.default ?? {}), ...m };
};
const { searchParamsToUrlQuery } = await importDep('next/dist/shared/lib/router/utils/querystring.js');
const { imagesEndpointSchema } = await repo('src/server/schema/images-endpoint.schema.ts');
const { QS } = await repo('src/utils/qs.ts');

const NEXT_CURSOR = 'feed:4:12';

// Each query string as the client sends it (after the `?`).
const queries = [
  // A repeated key the schema reads as a scalar: its 400, one issue per such key, in shape order.
  'limit=10&limit=20',
  'page=1&page=2',
  'postId=1&postId=2',
  'modelId=1&modelId=2',
  'modelVersionId=1&modelVersionId=1',
  'imageId=1&imageId=2',
  'username=a&username=b',
  'userId=1&userId=2',
  'period=Day&period=Week',
  'sort=Newest&sort=Newest',
  'nsfw=true&nsfw=X',
  'browsingLevel=1&browsingLevel=2',
  'cursor=1&cursor=2',
  'type=image&type=video',
  'withMeta=true&withMeta=false',
  'requiringMeta=true&requiringMeta=true',
  'flatMeta=1&flatMeta=0',
  'withTags=true&withTags=true',
  'limit=1&limit=2&limit=3',
  'withTags=1&limit=5&withTags=0&limit=6&sort=a&sort=b',
  'modelVersionId=7&modelVersionId=7&limit=20&nsfw=true&withMeta=true',
  'limit=1&limit=2&foo=bar',
  // A booleanString (or nsfw) the schema rejects: case-insensitive, never trimmed.
  'withMeta=maybe',
  'withTags=',
  'requiringMeta=truthy',
  'flatMeta=2',
  'withMeta=%20true',
  'withMeta=d%C4%B0sabled',
  'nsfw=maybe',
  'nsfw=',
  'nsfw=soft',
  'withMeta=TRUE&flatMeta=No&nsfw=Soft',
  // A sort outside ImageSort (its 400), and the two ImageSort values the feed does not serve (the
  // schema accepts them; the feed mapper refuses them later).
  'sort=Most+Downloaded',
  'sort=newest',
  'sort=',
  'sort=Random',
  'sort=Recently+Added',
  // A baseModels part, or element, that is no base model name: one issue per such part, at its index.
  'baseModels=SDXL',
  'baseModels=Pony,SDXL,Flux,SD%201.5',
  'baseModels=Pony,',
  'baseModels=%20Pony%20,SDXL%201.0',
  'baseModels=Pony%C2%A0',
  'baseModels=SDXL&baseModels=Pony',
  'baseModels=Pony&baseModels=%20Pony',
  // Several kinds at once: one issue each, in shape order.
  'withMeta=maybe&limit=1&limit=2&sort=Most+Downloaded&baseModels=SDXL',
  // A repeated key the schema reads as an array (each element as one part: no split, baseModels not
  // trimmed).
  'tags=5&tags=7',
  'tags=5&tags=5&limit=2',
  'tags=%205&tags=7',
  'tags=5&tags=',
  'tags=5,6&tags=7',
  'ids=3&ids=4',
  'ids=3&ids=0',
  'baseModels=Pony&baseModels=SDXL+1.0',
  'baseModels=Pony&baseModels=SDXL+1.0&tags=9&tags=8&sort=Newest',
];

const cases = [];
for (const query of queries) {
  const reqQuery = searchParamsToUrlQuery(new URLSearchParams(query));
  const r = imagesEndpointSchema.safeParse(reqQuery);
  if (!r.success) {
    cases.push({ query, status: 400, body: JSON.stringify({ error: r.error }) });
    continue;
  }
  cases.push({
    query,
    status: 'accepted',
    parsed: r.data,
    nextPageQuery: QS.stringify({ ...reqQuery, cursor: NEXT_CURSOR }),
  });
}
const out = {
  description:
    "GET /api/v1/images queries judged by the app's imagesEndpointSchema over Next's req.query: the route's 400 body, or the parsed input and getNextPage's query string (cursor " +
    NEXT_CURSOR +
    ').',
  nextCursor: NEXT_CURSOR,
  cases,
};
mkdirSync(join(HERE, 'v1-images-input'), { recursive: true });
writeFileSync(join(HERE, 'v1-images-input', 'schema.json'), JSON.stringify(out, null, 2) + '\n');
console.log('wrote', cases.length, 'cases');
