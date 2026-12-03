import { beforeEach, describe, expect, it } from 'vitest';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { bustFetchThroughCache } from '~/server/utils/cache-helpers';

// bustFetchThroughCache must thread `compress` to BOTH the get and the set, so busting a
// compressed key reads and writes it with the matching codec instead of failing to decode,
// evicting, and silently doing nothing.

const store = new Map<string, unknown>();
const setCompressFlags = new Map<string, boolean | undefined>();
const packedGet = redisMock.redis.packed.get;

const COMPRESSED_KEY = 'packed:caches:compressed-thing:42';
const PLAIN_KEY = 'packed:caches:plain-thing:42';

const compressArgOf = (key: string) =>
  (packedGet.mock.calls.find((c) => c[0] === key)?.[1] as { compress?: boolean } | undefined)
    ?.compress;

beforeEach(() => {
  store.clear();
  setCompressFlags.clear();
  packedGet
    .mockReset()
    .mockImplementation(async (key: string) => (store.has(key) ? store.get(key) : null));
  redisMock.redis.packed.set
    .mockReset()
    .mockImplementation(
      async (key: string, value: unknown, _opts?: unknown, packed?: { compress?: boolean }) => {
        store.set(key, value);
        setCompressFlags.set(key, packed?.compress);
      }
    );
});

describe('bustFetchThroughCache compress threading', () => {
  it('threads compress=true to the get AND the set when busting a compressed key', async () => {
    store.set(COMPRESSED_KEY, { data: { x: 1 }, cachedAt: 999 });

    await bustFetchThroughCache(COMPRESSED_KEY as never, { compress: true });

    expect(compressArgOf(COMPRESSED_KEY)).toBe(true);
    expect(setCompressFlags.get(COMPRESSED_KEY)).toBe(true);
    // The bust happened: staleness reset rather than a silent no-op.
    expect((store.get(COMPRESSED_KEY) as { cachedAt: number }).cachedAt).toBe(0);
  });

  it('defaults to compress=false for uncompressed callers', async () => {
    store.set(PLAIN_KEY, { data: { y: 2 }, cachedAt: 999 });

    await bustFetchThroughCache(PLAIN_KEY as never);

    expect(compressArgOf(PLAIN_KEY)).toBeFalsy();
    expect(setCompressFlags.get(PLAIN_KEY)).toBeFalsy();
    expect((store.get(PLAIN_KEY) as { cachedAt: number }).cachedAt).toBe(0);
  });
});
