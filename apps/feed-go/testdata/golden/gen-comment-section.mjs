// Writes testdata/golden/comment-section/seed.sql and cases.json: what commentv3's read service
// (src/server/services/commentv3/read.service.ts: getCommentSection, countSectionComments,
// getCommentLock) sends to Postgres and answers, case by case, from the app's real code on PGlite:
//
//   TZ=UTC node --import tsx apps/feed-go/testdata/golden/gen-comment-section.mjs
//
// (from the repo root, with the repo's node_modules: see README.md). The cases, the seed and the
// recording live in src/server/services/commentv3/__tests__/feed-go-section-golden.ts, which
// src/server/__tests__/feed-go-comment-section.test.ts runs again in the app's tests.
//
// Outside vitest the app's env check and Flipt client cannot load, so the profanity mask module is
// replaced by masking over clean text (what the test mocks it to): every `maskedContent` is null.
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const REPO = process.cwd();
const require = createRequire(import.meta.url);
const Module = require('node:module');
const load = Module._load;
Module._load = function (request, ...rest) {
  if (/profanity-mask\.service(\.ts)?$/.test(request))
    return { maskProfanityInHtml: async (htmls) => htmls.map(() => null) };
  return load.call(this, request, ...rest);
};

const golden = await import(
  join(REPO, 'src/server/services/commentv3/__tests__/feed-go-section-golden.ts')
);
const { PGlite } = await import('@electric-sql/pglite');
const { ltree } = await import('@electric-sql/pglite/contrib/ltree');

const seed = golden.goldenSeed();
const pg = new PGlite({ extensions: { ltree } });
await pg.exec(seed);
const file = await golden.runGoldenCases(pg);
await pg.close();

const dir = join(REPO, golden.GOLDEN_DIR);
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, 'seed.sql'), seed);
// One case per line, so a regenerated file diffs by case.
const lines = [
  '{"statements": [',
  file.statements.map((sql) => ` ${JSON.stringify(sql)}`).join(',\n'),
  '], "cases": [',
  file.cases.map((c) => ` ${JSON.stringify(c)}`).join(',\n'),
  ']}',
];
writeFileSync(join(dir, 'cases.json'), lines.join('\n') + '\n');
console.log(`wrote ${file.cases.length} cases to ${golden.GOLDEN_DIR}`);
