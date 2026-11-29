// Generates model-getall-zod/responses.json (see README.md, "model-getall-zod").
//
//   TZ=UTC node --import tsx apps/feed-go/testdata/golden/gen-getall-zod.mjs
//
// Every answer here is the Node app's own output, nothing transcribed: a tRPC router built with
// the app's real input schema (getAllModelsInputSchema, which model.getAll's router reads,
// src/server/routers/model.router.ts) and the app's real errorFormatter
// (src/server/trpc/error-formatter.ts), in a production build (`isDev: false`: no `data.stack`),
// is called through @trpc/server's own fetch adapter for one unbatched GET query, and the status
// and body it answers are recorded as they came. The body is the superjson envelope; the devalue one
// is `devalue.stringify` of the same shape, as the app's response transformer writes it
// (`JSON.stringify({ error: devalue.stringify(shape) })`).
//
// The procedure resolves to a sentinel, so a case the schema accepts is recorded as status 200:
// such a case is not a ZodError, and feed-go does not answer it from this file.
process.env.TZ = 'UTC';

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importDep } from './pack.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = process.cwd();
async function repo(path) {
  const m = await import(join(REPO, path));
  return { ...(m.default ?? {}), ...m };
}

const superjson = (await importDep('superjson')).default;
const devalue = await importDep('devalue');
const trpc = await importDep('@trpc/server');
const fetchAdapter = await importDep('@trpc/server/adapters/fetch');
const { getAllModelsInputSchema } = await repo('src/server/schema/model.schema.ts');
const { errorFormatter } = await repo('src/server/trpc/error-formatter.ts');

const t = trpc.initTRPC.create({ transformer: superjson, errorFormatter, isDev: false });
const router = t.router({
  model: t.router({
    getAll: t.procedure.input(getAllModelsInputSchema).query(() => 'schema-accepted'),
  }),
});

// Each case is the `json` of the superjson input envelope the site's client sends.
const cases = [
  { name: 'page-number', json: { page: 2 } },
  { name: 'page-string', json: { page: '2' } },
  { name: 'page-boolean', json: { page: true } },
  { name: 'page-false', json: { page: false } },
  { name: 'page-zero', json: { page: 0 } },
  { name: 'page-empty-string', json: { page: '' } },
  { name: 'page-null', json: { page: null } },
  { name: 'page-array', json: { page: [1] } },
  { name: 'page-object', json: { page: {} } },
  {
    name: 'page-beside-valid-keys',
    json: {
      page: 3,
      limit: 20,
      sort: 'Newest',
      period: 'Week',
      browsingLevel: 1,
      types: ['LORA'],
      username: 'Some User',
      excludedTagIds: [5],
    },
  },
  { name: 'page-beside-unknown-key', json: { page: 2, notASchemaKey: 1 } },
  // Two issues: zod reports both, in the schema's key order (feed-go hands these back).
  { name: 'page-and-bad-sort', json: { page: 2, sort: 'NotASort' } },
  { name: 'no-page', json: { sort: 'Newest' } },
  // zod strips a key outside the schema: accepted.
  { name: 'unknown-key-alone', json: { sort: 'Newest', notASchemaKey: 1 } },
];

const out = [];
for (const c of cases) {
  const input = JSON.stringify({ json: c.json });
  const url = `https://civitai.example.test/api/trpc/model.getAll?input=${encodeURIComponent(input)}`;
  const res = await fetchAdapter.fetchRequestHandler({
    endpoint: '/api/trpc',
    req: new Request(url, { method: 'GET' }),
    router,
    createContext: () => ({}),
  });
  const body = await res.text();
  const entry = { name: c.name, input, status: res.status, body };
  if (res.status !== 200) {
    const shape = JSON.parse(body).error.json;
    entry.devalueBody = JSON.stringify({ error: devalue.stringify(shape) });
  }
  out.push(entry);
}

const dir = join(HERE, 'model-getall-zod');
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, 'responses.json'), JSON.stringify({ cases: out }, null, 2) + '\n');
console.log(`wrote ${out.length} cases`);
