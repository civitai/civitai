import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

/**
 * Stopgap code is tagged `@stopgap: <slug>` and the slug has an entry in docs/dev/stopgaps.md saying
 * when it comes out and what replaces it. Deleting the code means deleting its entry, and an entry
 * with no code left fails here.
 */

const REPO = path.resolve(__dirname, '../../../..');
const LEDGER = 'docs/dev/stopgaps.md';
const ROOTS = ['src', 'packages', 'apps', 'docs', 'scripts'];
const SKIP_DIRS = new Set(['node_modules', '.next', 'dist', 'build', '.svelte-kit', '.turbo']);
const EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.mjs', '.svelte', '.go', '.md', '.sql']);
const SELF = 'src/server/services/__tests__/no-untracked-stopgap.test.ts';

const TAG = /@stopgap: ([a-z0-9-]+)/g;
const TEST_OR_DOC = /\.test\.[a-z]+$|(^|\/)__tests__\/|\.md$/;
const ENTRY = /^## ([a-z0-9-]+)\s*$/gm;

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (EXTENSIONS.has(path.extname(entry))) out.push(full);
  }
  return out;
}

const files = ROOTS.filter((root) => existsSync(path.join(REPO, root)))
  .flatMap((root) => walk(path.join(REPO, root)))
  .map((file) => path.relative(REPO, file).split(path.sep).join('/'))
  .filter((file) => file !== SELF && file !== LEDGER);

const tagged = new Map<string, string[]>();
for (const file of files) {
  for (const [, slug] of readFileSync(path.join(REPO, file), 'utf8').matchAll(TAG)) {
    tagged.set(slug, [...(tagged.get(slug) ?? []), file]);
  }
}

const ledger = readFileSync(path.join(REPO, LEDGER), 'utf8');
const entries = new Map(
  [...ledger.matchAll(ENTRY)].map((match, i, all) => [
    match[1],
    ledger.slice(match.index, all[i + 1]?.index ?? ledger.length),
  ])
);

describe('every stopgap is in the ledger, and every ledger entry is still in the code', () => {
  it('the scan reached the source tree', () => {
    expect(files.length).toBeGreaterThan(1000);
  });

  it('every @stopgap tag has a ledger entry', () => {
    const missing = [...tagged].filter(([slug]) => !entries.has(slug));
    expect(missing, `add a "## <slug>" entry to ${LEDGER}`).toEqual([]);
  });

  // A tag left in a test or a doc does not keep an entry alive once the code it covered is gone.
  it('every ledger entry still tags some code', () => {
    const isCode = (file: string) => !TEST_OR_DOC.test(file);
    const stale = [...entries.keys()].filter((slug) => !tagged.get(slug)?.some(isCode));
    expect(stale, `the code is gone: delete its entry from ${LEDGER}`).toEqual([]);
  });

  it('every ledger entry says when it comes out and what replaces it', () => {
    const incomplete = [...entries].filter(
      ([, text]) => !text.includes('**Remove when:**') || !text.includes('**Replaced by:**')
    );
    expect(incomplete.map(([slug]) => slug)).toEqual([]);
  });
});
