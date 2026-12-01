import { describe, expect, it } from 'vitest';

import {
  BLOCK_READY_TIMEOUT_MS,
  DEV_TUNNEL_READY_TIMEOUT_MS,
  DEV_TUNNEL_TIMEOUT_AUTO_RETRIES,
  TOKEN_WAIT_TIMEOUT_MS,
  decideAutoRetry,
  readyWaitPolicyFor,
} from '../pageBlockHostLogic';
import { BLOCK_HOST_DEEP_LINK_BASE } from '../blockInitFragmentGate';
import type { BlockHostSurface } from '../blockInitFragmentGate';
import { maxInitPostsWithin } from '../iframeInitController';
import { MAX_LAUNCH_INIT_POSTS, MAX_LAUNCH_SAMPLE_MS } from '../launchTimings';

/**
 * The BLOCK_READY wait per surface. Only the author's dev tunnel differs: a 30 s
 * window, ONE automatic reload after a timeout, and dev-server copy. Literal values
 * are the contract and are pinned as literals.
 */

// Every surface, taken from a production TOTAL record over `BlockHostSurface` so a
// new surface joins this ledger without anyone remembering to add it.
const ALL_SURFACES = Object.keys(BLOCK_HOST_DEEP_LINK_BASE) as BlockHostSurface[];

describe('readyWaitPolicyFor — the one surface check', () => {
  it('the ledger really is every surface (positive control)', () => {
    expect([...ALL_SURFACES].sort()).toEqual(
      ['dev-tunnel', 'model-slot', 'page-run', 'private-run', 'review-preview'].sort()
    );
  });

  it('dev-tunnel: 30 s, ONE auto-retry on timeout, dev-server copy', () => {
    expect(readyWaitPolicyFor('dev-tunnel')).toEqual({
      readyTimeoutMs: 30_000,
      timeoutAutoRetries: 1,
      timeoutCopy: 'dev-server',
    });
    expect(DEV_TUNNEL_READY_TIMEOUT_MS).toBe(30_000);
    expect(DEV_TUNNEL_TIMEOUT_AUTO_RETRIES).toBe(1);
  });

  it('every OTHER surface: unchanged 10 s, the full auto-retry budget on timeout, default copy', () => {
    const others = ALL_SURFACES.filter((s) => s !== 'dev-tunnel');
    expect(others).toHaveLength(4);
    for (const surface of others) {
      expect(readyWaitPolicyFor(surface), surface).toEqual({
        readyTimeoutMs: 10_000,
        timeoutAutoRetries: 2,
        timeoutCopy: 'default',
      });
    }
    expect(BLOCK_READY_TIMEOUT_MS).toBe(10_000);
  });
});

/**
 * The timeout budget as the host passes it: read from `readyWaitPolicyFor`, so
 * these pin the surface → decision path, not a hand-picked number.
 */
describe('decideAutoRetry — the timeout budget per surface', () => {
  const base = { reminted: 0, canRemint: true };
  const devTunnel = readyWaitPolicyFor('dev-tunnel').timeoutAutoRetries;
  const pageRun = readyWaitPolicyFor('page-run').timeoutAutoRetries;

  it('dev-tunnel: the FIRST `timeout` retries once — attempt 1 of 1, after the first backoff', () => {
    expect(
      decideAutoRetry({ ...base, attempts: 0, status: 'timeout', timeoutAutoRetries: devTunnel })
    ).toEqual({ kind: 'retry', attempt: 1, maxAttempts: 1, delayMs: 2_000, remint: false });
  });

  it('dev-tunnel: the SECOND `timeout` settles', () => {
    expect(
      decideAutoRetry({ ...base, attempts: 1, status: 'timeout', timeoutAutoRetries: devTunnel })
    ).toEqual({ kind: 'none' });
  });

  it('every other surface: a `timeout` retries twice (1 of 2, 2 of 2), then settles', () => {
    for (const surface of ALL_SURFACES.filter((s) => s !== 'dev-tunnel')) {
      const budget = readyWaitPolicyFor(surface).timeoutAutoRetries;
      const at = (attempts: number) =>
        decideAutoRetry({ ...base, attempts, status: 'timeout', timeoutAutoRetries: budget });
      expect(at(0), surface).toEqual({
        kind: 'retry',
        attempt: 1,
        maxAttempts: 2,
        delayMs: 2_000,
        remint: false,
      });
      expect(at(1), surface).toEqual({
        kind: 'retry',
        attempt: 2,
        maxAttempts: 2,
        delayMs: 5_000,
        remint: false,
      });
      expect(at(2), surface).toEqual({ kind: 'none' });
    }
  });

  it('omitted is the same as every other surface’s budget', () => {
    expect(pageRun).toBe(2);
    expect(decideAutoRetry({ ...base, attempts: 1, status: 'timeout' }).kind).toBe('retry');
    expect(decideAutoRetry({ ...base, attempts: 2, status: 'timeout' }).kind).toBe('none');
  });

  it('the dev-tunnel budget touches ONLY `timeout` — fatal and auth terminals keep theirs', () => {
    for (const status of ['fatal', 'no_token', 'error'] as const) {
      expect(
        decideAutoRetry({ ...base, attempts: 1, status, timeoutAutoRetries: devTunnel }).kind,
        status
      ).toBe('retry');
    }
    expect(
      decideAutoRetry({ ...base, attempts: 1, status: 'fatal', timeoutAutoRetries: devTunnel })
    ).toMatchObject({ kind: 'retry', attempt: 2, maxAttempts: 2 });
  });
});

/**
 * The launch-sample caps were derived for the 10 s window (`worstReachableLaunchMs`).
 * A dev-tunnel launch that succeeds on its FIRST attempt — the full token wait plus
 * the full 30 s window — must still be recorded, never dropped.
 */
describe('dev-tunnel first-attempt launch stays inside the sample caps', () => {
  it('duration: token wait + 30 s window < MAX_LAUNCH_SAMPLE_MS', () => {
    expect(TOKEN_WAIT_TIMEOUT_MS + DEV_TUNNEL_READY_TIMEOUT_MS).toBeLessThan(MAX_LAUNCH_SAMPLE_MS);
  });

  it('init posts: one 30 s attempt (+ the BLOCK_HELLO push) < MAX_LAUNCH_INIT_POSTS', () => {
    expect(maxInitPostsWithin(DEV_TUNNEL_READY_TIMEOUT_MS) + 1).toBeLessThan(MAX_LAUNCH_INIT_POSTS);
  });
});
