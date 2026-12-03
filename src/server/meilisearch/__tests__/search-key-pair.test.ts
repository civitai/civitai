import { describe, expect, it, vi } from 'vitest';
import type { SearchKeyProbeResult } from '~/server/meilisearch/search-key-pair';
import { SEARCH_KEY_VERIFY_INTERVAL_MS, SearchKeyPair } from '~/server/meilisearch/search-key-pair';

/** A probe for a backend that knows only the `known` keys. */
const backendKnowing = (...known: string[]) =>
  vi.fn(
    async (key: string): Promise<SearchKeyProbeResult> => (known.includes(key) ? 'ok' : 'invalid')
  );

describe('SearchKeyPair.verify', () => {
  it('checks at most once per interval, and callers during a check wait for it', async () => {
    const keys = new SearchKeyPair('test', 'old', 'new');
    const probe = backendKnowing('new');

    await Promise.all([keys.verify(probe, { now: 1_000 }), keys.verify(probe, { now: 1_000 })]);
    expect(probe.mock.calls.map(([key]) => key)).toEqual(['old', 'new']);
    expect(keys.key).toBe('new');

    await keys.verify(probe, { now: 1_000 + SEARCH_KEY_VERIFY_INTERVAL_MS - 1 });
    expect(probe).toHaveBeenCalledTimes(2);

    // A rollback to the old master is noticed at the next check.
    const rolledBack = backendKnowing('old');
    await keys.verify(rolledBack, { now: 1_000 + SEARCH_KEY_VERIFY_INTERVAL_MS });
    expect(rolledBack.mock.calls.map(([key]) => key)).toEqual(['new', 'old']);
    expect(keys.key).toBe('old');
  });

  it('a probe with no verdict switches nothing and checks no other key', async () => {
    const keys = new SearchKeyPair('test', 'old', 'new');
    const probe = vi.fn(async (): Promise<SearchKeyProbeResult> => 'error');
    await keys.verify(probe, { now: 0 });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(keys.key).toBe('old');
  });
});
