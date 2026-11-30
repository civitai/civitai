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

/** The app's answer to one case: status, superjson body, and for an error its devalue body. */
async function answer(c) {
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
  return entry;
}

const out = [];
for (const c of cases) out.push(await answer(c));

const dir = join(HERE, 'model-getall-zod');
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, 'responses.json'), JSON.stringify({ cases: out }, null, 2) + '\n');
console.log(`wrote ${out.length} cases`);

// --- null.json and internal/modelfeed/zod_null_messages.go ---
//
// A JSON null on each schema key, alone, and a few controls. Keys the schema accepts null on (it
// preprocesses or transforms it) answer 200. `browsingLevel` is left out: the app's applyDomainFeature
// middleware rewrites the raw level before the schema reads it (clampRequestBrowsingLevels), so its
// answer to a null depends on the domain and the viewer, which this stub router does not model.
// `page` is responses.json's.
const keys = Object.keys(getAllModelsInputSchema.shape).filter((k) => k !== 'browsingLevel' && k !== 'page');
const nullCases = keys.map((k) => ({ name: `null-${k}`, json: { [k]: null } }));
nullCases.push(
  { name: 'beside-valid-keys', json: { tag: null, sort: 'Newest', limit: 20, username: 'Some User', types: ['LORA'] } },
  { name: 'beside-unknown-key', json: { tag: null, notASchemaKey: 1 } },
  { name: 'beside-accepted-nulls', json: { tag: null, limit: null, allowCommercialUse: null } },
  { name: 'two-nulls', json: { tag: null, username: null } },
  { name: 'null-and-bad-sort', json: { tag: null, sort: 'NotASort' } }
);
const nullOut = [];
for (const c of nullCases) nullOut.push(await answer(c));
writeFileSync(join(dir, 'null.json'), JSON.stringify({ cases: nullOut }, null, 2) + '\n');

// The one-issue message of each key whose null the schema refuses, for feed-go to answer with. A
// message that names an enum's values is left out: its text follows the enum, which nothing here
// holds in step with the app, so feed-go hands those back.
const messages = {};
for (const e of nullOut) {
  const key = e.name.slice('null-'.length);
  if (!e.name.startsWith('null-') || !keys.includes(key) || e.status !== 400) continue;
  const message = JSON.parse(e.body).error.json.message;
  if (JSON.parse(message).length !== 1 || message.includes('"values"')) continue;
  messages[key] = message;
}
const sorted = Object.keys(messages).sort();
// The keys whose null the schema accepts (each case answered 200).
const accepted = nullOut
  .filter((e) => e.name.startsWith('null-') && keys.includes(e.name.slice('null-'.length)) && e.status === 200)
  .map((e) => e.name.slice('null-'.length))
  .sort();
writeFileSync(
  join(HERE, '../../internal/modelfeed/zod_null_messages.go'),
  `// Code generated by testdata/golden/gen-getall-zod.mjs from the app's getAllModelsInputSchema; DO NOT EDIT.

package modelfeed

// zodNullMessages is, per model.getAll input key, the ZodError message the app answers an input whose
// only issue is a JSON null on that key (testdata/golden/model-getall-zod/null.json holds the whole
// answers). A key absent here is one the schema accepts null on, one whose message names an enum's
// values, or browsingLevel.
var zodNullMessages = map[string]string{
${sorted.map((k) => `\t${JSON.stringify(k)}: ${JSON.stringify(messages[k])},`).join('\n')}
}

// zodNullAccepted are the keys whose null the schema accepts (it preprocesses or transforms it).
var zodNullAccepted = map[string]bool{
${accepted.map((k) => `\t${JSON.stringify(k)}: true,`).join('\n')}
}
`
);
console.log(`wrote ${nullOut.length} null cases, ${sorted.length} messages`);
