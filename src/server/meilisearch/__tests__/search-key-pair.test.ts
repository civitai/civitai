import { beforeEach, describe, expect, it, vi } from 'vitest';
import { logToAxiom } from '~/server/logging/client';
import type { SearchKeyProbeResult } from '~/server/meilisearch/search-key-pair';
import { SEARCH_KEY_VERIFY_INTERVAL_MS, SearchKeyPair } from '~/server/meilisearch/search-key-pair';

vi.mock('~/server/logging/client', () => ({ logToAxiom: vi.fn() }));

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

describe('SearchKeyPair.resent', () => {
  const INVALID = 'invalid_api_key';
  const errors = () =>
    vi
      .mocked(logToAxiom)
      .mock.calls.filter(([entry]) => (entry as { type: string }).type === 'error');
  const refusedBoth = (active: string, reason = 'request') => ({
    type: 'error',
    name: 'search-key-pair',
    message: 'Search backend refused both keys',
    payload: { pair: 'pair-a', active, reason },
  });

  beforeEach(() => {
    vi.mocked(logToAxiom).mockClear();
  });

  it('a request refused with both keys says so once, not on every refusal', () => {
    const keys = new SearchKeyPair('pair-a', 'old', 'new');
    // The request went out with `old` and was refused; the resend with `new` is refused too.
    keys.resent('new', 401, INVALID);
    keys.resent('new', 403, INVALID);
    expect(errors()).toEqual([[refusedBoth('current')]]);
    expect(keys.key).toBe('old');
  });

  it('once a key is accepted again, a later double refusal says so again', () => {
    const keys = new SearchKeyPair('pair-a', 'old', 'new');
    keys.resent('new', 401, INVALID);
    keys.resent('new', 200, undefined);
    expect(keys.key).toBe('new');
    keys.resent('old', 403, INVALID);
    expect(errors()).toEqual([[refusedBoth('current')], [refusedBoth('next')]]);
  });

  it('a refusal the resend clears is not reported as both refused', () => {
    const keys = new SearchKeyPair('pair-a', 'old', 'new');
    keys.resent('new', 200, undefined);
    // No verdict on the key: neither a switch nor a report.
    keys.resent('old', 503, undefined);
    keys.resent('old', undefined, undefined);
    expect(errors()).toEqual([]);
    expect(keys.key).toBe('new');
    // Control: the same pair does report a double refusal, so the empty list above is not blind.
    keys.resent('old', 401, INVALID);
    expect(errors()).toEqual([[refusedBoth('next')]]);
  });

  it('a first send the backend accepts re-arms the log, with no resend in between', () => {
    const keys = new SearchKeyPair('pair-a', 'old', 'new');
    keys.resent('new', 401, INVALID);
    // A key the pair does not hold proves nothing about the pair.
    keys.accepted('stranger');
    keys.accepted(undefined);
    keys.resent('new', 403, INVALID);
    expect(errors()).toEqual([[refusedBoth('current')]]);
    // The backend takes the active key again: requests succeed on their first send.
    keys.accepted('old');
    expect(keys.key).toBe('old');
    keys.resent('new', 401, INVALID);
    expect(errors()).toEqual([[refusedBoth('current')], [refusedBoth('current')]]);
    expect(vi.mocked(logToAxiom)).toHaveBeenCalledTimes(2);
  });

  it('the probe and the request path share one once-flag, and an ok probe re-arms both', async () => {
    const keys = new SearchKeyPair('pair-a', 'old', 'new');
    await keys.verify(backendKnowing(), { now: 0 });
    // The probe already said so: the request path does not say it again.
    keys.resent('new', 401, INVALID);
    expect(errors()).toEqual([[refusedBoth('current', 'probe')]]);
    // The active key is accepted by the next probe, so the next double refusal is logged.
    await keys.verify(backendKnowing('old'), { now: SEARCH_KEY_VERIFY_INTERVAL_MS });
    keys.resent('new', 401, INVALID);
    expect(errors()).toEqual([
      [refusedBoth('current', 'probe')],
      [refusedBoth('current', 'request')],
    ]);
  });
});
