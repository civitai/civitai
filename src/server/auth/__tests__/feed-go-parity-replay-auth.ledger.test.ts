import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The authenticated feed-go parity replay (feed-go-parity-replay-auth.ts) turns per-key bookkeeping
 * OFF, so every place that reads it is a place that skips a side effect. They are a closed ledger:
 * a new reader (or one going away) fails here, whichever direction, and has to be argued for. Each
 * entry says what it skips; feed-go-parity-replay-auth.test.ts shows each skip happens only for a
 * signed replay.
 */

const REPO_ROOT = path.resolve(__dirname, '../../../..');

function count(pattern: RegExp): Record<string, number> {
  const files = execFileSync('git', ['ls-files', '-z', 'src', 'packages'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  })
    .split('\0')
    .filter((f) => /\.(ts|tsx|js|mjs)$/.test(f) && !/__tests__\//.test(f) && !/\.test\./.test(f))
    .filter((f) => fs.existsSync(path.join(REPO_ROOT, f)));
  const out: Record<string, number> = {};
  for (const f of files) {
    const n = (fs.readFileSync(path.join(REPO_ROOT, f), 'utf8').match(pattern) ?? []).length;
    if (n) out[f] = n;
  }
  return out;
}

describe('ledger: what an authenticated parity replay skips', () => {
  it('isAuthenticatedParityReplay is read by exactly the suppressions', () => {
    expect(count(/\bisAuthenticatedParityReplay\s*\(/g)).toEqual({
      // The definition.
      'src/server/auth/feed-go-parity-replay-auth.ts': 1,
      // decide: no throttle read, count or 429 (and so no onKeyMiss failure count);
      // authenticateRequestBearer: the lookup with skipLastUsedWrite.
      'src/server/auth/api-key-auth-throttle.ts': 2,
      // recordPersonalApiKeyAuthentication: no client signal, no personal-key metric.
      'src/server/auth/api-key-client-signals.ts': 1,
      // logScopeDecision: no second rest-scope-decision log line for a request already logged.
      'src/server/auth/session-scope.ts': 1,
    });
  });

  it('skipLastUsedWrite is set only for the replay and read only by the claim', () => {
    expect(count(/\bskipLastUsedWrite\b/g)).toEqual({
      // The option's declaration and its one read, guarding claimLastUsedWrite.
      'src/server/auth/bearer-token.ts': 2,
      // The one place it is set: an authenticated parity replay's lookup.
      'src/server/auth/api-key-auth-throttle.ts': 1,
      // Its documentation.
      'src/server/auth/feed-go-parity-replay-auth.ts': 1,
    });
  });

  it('positive control: the scan reads the tree', () => {
    expect(Object.keys(count(/\bgetSessionFromBearerToken\s*\(/g)).length).toBeGreaterThan(1);
  });
});
