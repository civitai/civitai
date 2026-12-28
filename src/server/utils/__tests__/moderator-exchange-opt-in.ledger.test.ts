import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

/**
 * The files that opt a moderator endpoint in to exchanged session tokens (`exchange` in
 * `defineModeratorEndpoint`). An exchanged token acts with the moderator's full authority on the endpoint
 * that accepts it; what keeps it narrow is that only these endpoints accept one.
 * Adding an endpoint here needs design review from the identity and moderation owners first.
 */
const OPTED_IN = ['src/server/api-routes/mod/image/set-nsfw-level.ts'];

/** Where the option is defined and checked, not used. */
const IMPLEMENTATION = [
  'src/server/utils/moderator-endpoint.ts',
  'src/server/auth/moderator-exchange-token.ts',
];

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const SRC = path.join(REPO_ROOT, 'src');

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== '__tests__' && entry.name !== 'node_modules') sourceFiles(full, out);
    } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

// `actsOnlyOn` and `ModeratorExchangeOptions` exist only for this option, so a file naming either opts in
// wherever it builds the definition. An `exchange` key, written out or shorthand, counts in any file
// that defines a moderator endpoint.
const OPTION_ONLY = /\bactsOnlyOn\b|\bModeratorExchangeOptions\b/;
const EXCHANGE_KEY = /\bexchange\s*[:,}]|['"]exchange['"]\s*:/;
const DEFINES_ENDPOINT = /\bdefineModerator(Stream)?Endpoint\b/;

function optsIn(source: string): boolean {
  return OPTION_ONLY.test(source) || (DEFINES_ENDPOINT.test(source) && EXCHANGE_KEY.test(source));
}

describe('moderator endpoints that accept exchanged session tokens', () => {
  it('are exactly the listed ones', () => {
    const found = sourceFiles(SRC)
      .map((file) => path.relative(REPO_ROOT, file).split(path.sep).join('/'))
      .filter((rel) => !IMPLEMENTATION.includes(rel))
      .filter((rel) => optsIn(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8')))
      .sort();
    expect(
      found,
      'An endpoint that accepts exchanged session tokens lets the exchanging client act there with the ' +
        "moderator's full authority. A new opt-in needs a moderation-lead and security review before it " +
        'joins OPTED_IN.'
    ).toEqual(OPTED_IN);
  });
});
