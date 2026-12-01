import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The CSAM private contact is private server config, rendered only into mod-only server responses.
 * Nothing outside the server and env layers may name its key or import its module, or it could
 * reach the client bundle.
 */
const SRC = join(__dirname, '../../..');
const NEEDLES = ['CSAM_PRIVATE_CONTACT', 'csam-private-contact'];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sourceFiles(path);
    return /\.(ts|tsx|js|jsx|mjs)$/.test(entry.name) ? [path] : [];
  });
}

const mentions = (files: string[]) =>
  files
    .filter((file) => NEEDLES.some((needle) => readFileSync(file, 'utf8').includes(needle)))
    .map((file) => relative(SRC, file));

const serverOnly = (rel: string) =>
  rel.startsWith('server/') || rel.startsWith('env/') || rel.includes('__tests__/');

describe('the CSAM private contact stays on the server', () => {
  const found = mentions(sourceFiles(SRC));

  it('finds the server module and the env key (control: the walk can see them)', () => {
    expect(found).toEqual(
      expect.arrayContaining(['server/services/csam-private-contact.ts', 'env/server-schema.ts'])
    );
  });

  it('is named by no client-reachable file', () => {
    expect(found.filter((rel) => !serverOnly(rel))).toEqual([]);
  });

  it('is not a NEXT_PUBLIC_ variable', () => {
    const schema = readFileSync(join(SRC, 'env/server-schema.ts'), 'utf8');
    expect(schema).not.toContain('NEXT_PUBLIC_CSAM_PRIVATE_CONTACT');
  });
});
