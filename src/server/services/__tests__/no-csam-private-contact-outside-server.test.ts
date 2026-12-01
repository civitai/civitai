import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The CSAM private contact is private server config, rendered only into mod-only server responses.
 * Outside the main app's server layer, its two server env files and tests, nothing in the repo may
 * name its key or import its module, or it could reach a client bundle.
 */
const ROOT = join(__dirname, '../../../..');
const NEEDLES = ['CSAM_PRIVATE_CONTACT', 'csam-private-contact'];
const SKIP_DIRS = new Set(['node_modules', '.git', '.next', 'dist', 'build', '.turbo', 'coverage']);
const SCANNED = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|svelte|mdx|json)$|^\.env/;
const ALLOWED = (rel: string) =>
  rel.startsWith('src/server/') ||
  rel === 'src/env/server-schema.ts' ||
  rel === 'src/env/server.ts' ||
  /\.test\.[cm]?[jt]sx?$/.test(rel);

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isSymbolicLink()) return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return SKIP_DIRS.has(entry.name) ? [] : files(path);
    return SCANNED.test(entry.name) ? [path] : [];
  });
}

const found = files(ROOT)
  .filter((file) => NEEDLES.some((needle) => readFileSync(file, 'utf8').includes(needle)))
  .map((file) => relative(ROOT, file).replace(/\\/g, '/'));

describe('the CSAM private contact stays on the server', () => {
  it('finds the server module and the env key (control: the walk can see them)', () => {
    expect(found).toEqual(
      expect.arrayContaining([
        'src/server/services/csam-private-contact.ts',
        'src/env/server-schema.ts',
      ])
    );
  });

  it('is named by no file outside the server layer, its env files and tests', () => {
    expect(found.filter((rel) => !ALLOWED(rel))).toEqual([]);
  });

  it('is never declared as a NEXT_PUBLIC_ variable in any env schema', () => {
    const schemas = found.filter((rel) => rel.startsWith('src/env/'));
    expect(schemas).toContain('src/env/server-schema.ts');
    for (const rel of schemas)
      expect(
        readFileSync(join(ROOT, rel), 'utf8').includes('NEXT_PUBLIC_CSAM_PRIVATE_CONTACT'),
        rel
      ).toBe(false);
  });
});
