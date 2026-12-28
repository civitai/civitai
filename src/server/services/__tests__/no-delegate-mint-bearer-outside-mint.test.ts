import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

/**
 * A delegate agent OAuth token (`BlockDelegate`) resolves to no bearer session unless the caller
 * passes `allowDelegateMint`, which only the delegate mint may do. Every non-test line
 * naming `allowDelegateMint` is counted here per file, so a new caller changes a count. Letting a
 * delegate token authenticate anywhere else is a design change: make it there first, then here.
 */
const LEDGER: Record<string, number> = {
  // the option type and the refusal
  'src/server/auth/bearer-token.ts': 2,
  // the block-token mint's delegate path
  'src/server/services/blocks/delegate-mint-handler.ts': 1,
};

function mentions(): Record<string, number> {
  const out = execFileSync(
    'git',
    ['grep', '--untracked', '-c', 'allowDelegateMint', '--', 'src', 'packages', 'apps'],
    { encoding: 'utf8' }
  );
  const counts: Record<string, number> = {};
  for (const line of out.split('\n').filter(Boolean)) {
    const at = line.lastIndexOf(':');
    const file = line.slice(0, at);
    if (/(\.test\.|__tests__\/)/.test(file)) continue;
    counts[file] = Number(line.slice(at + 1));
  }
  return counts;
}

describe('delegate tokens authenticate only where the delegate mint opts in', () => {
  it('every non-test line naming allowDelegateMint is in the ledger, at its count', () => {
    expect(mentions()).toEqual(LEDGER);
  });
});
