// Generates zod-errors/: the app's own 400 answers to image.getInfinite inputs its schema rejects,
// captured from the real stack rather than transcribed: the repo's getInfiniteImagesSchema
// (src/server/schema/image.schema.ts) and zod, @trpc/server's resolveResponse (fetchRequestHandler
// shares it with the pages adapter the app mounts), the app's errorFormatter
// (src/server/trpc/error-formatter.ts), and the response writers the transformer picks
// (superjson.serialize, or writeSerializeWithFallback from src/shared/utils/trpc-union-transformer.ts
// for a devalue answer). A production build (isDev false: no `data.stack`).
//
//   TZ=UTC node --import tsx apps/feed-go/testdata/golden/gen-zod-errors.mjs   # from the repo root
//
// Needs the repo's node_modules (from a worktree without one, symlink the clone's in for the run).
// The Go side (internal/server/zod_answer_test.go) compares feed-go's answer with these bytes.
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importDep } from './pack.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = process.cwd();
const repo = async (path) => {
  const m = await import(join(REPO, path));
  return { ...(m.default ?? {}), ...m };
};
const { initTRPC } = await importDep('@trpc/server');
const { fetchRequestHandler } = await importDep('@trpc/server/adapters/fetch');
const superjson = (await importDep('superjson')).default;
const { getInfiniteImagesSchema } = await repo('src/server/schema/image.schema.ts');
const { errorFormatter } = await repo('src/server/trpc/error-formatter.ts');
const { unionDeserialize, writeSerializeWithFallback } = await repo(
  'src/shared/utils/trpc-union-transformer.ts'
);

/** The app's router shape for the one procedure, with the response write `serialize`. */
function routerWith(serialize) {
  const t = initTRPC.create({
    isDev: false,
    transformer: {
      input: { serialize: superjson.serialize, deserialize: unionDeserialize },
      output: { serialize, deserialize: unionDeserialize },
    },
    errorFormatter,
  });
  return t.router({
    image: t.router({ getInfinite: t.procedure.input(getInfiniteImagesSchema).query(() => null) }),
  });
}

async function capture(query, serialize) {
  const res = await fetchRequestHandler({
    endpoint: '/api/trpc',
    req: new Request(`http://golden.example.test/api/trpc/image.getInfinite${query}`),
    router: routerWith(serialize),
    createContext: () => ({}),
  });
  return { status: res.status, body: await res.text() };
}

const cases = [
  {
    name: 'infinite-no-input',
    description:
      'GET image.getInfinite with no `input` query parameter (or an empty one): tRPC passes `undefined` to the schema, whose z.object rejects it.',
    queries: ['', '?input=', '?json%5Bsort%5D=Newest'],
  },
];
for (const c of cases) {
  const out = { name: c.name, description: c.description, answers: [] };
  for (const query of c.queries) {
    const superjsonAnswer = await capture(query, superjson.serialize);
    const devalueAnswer = await capture(query, writeSerializeWithFallback);
    out.answers.push({ query, superjson: superjsonAnswer, devalue: devalueAnswer });
  }
  writeFileSync(join(HERE, 'zod-errors', `${c.name}.json`), JSON.stringify(out, null, 2) + '\n');
  console.log('wrote', c.name);
}
