import { readFileSync } from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { redisMock } from '~/__tests__/mocks/redis.mock';

/**
 * feed-go's hosts-cache write-back (apps/feed-go, DESIGN.md §22.5, FEED_GO_REMIX_GALLERY_HOSTS_WRITEBACK)
 * writes what this cache's fill writes, as pinned in apps/feed-go/testdata/golden/remix-gallery/writes/
 * hosts.json (feed-go's TestHostsWriteBack holds its bytes to the same file). That file's values are
 * written by gen-remix-gallery.mjs; this test holds them to the REAL fill: getRemixGalleryHostsWithEntries
 * over two misses, one the lookup finds and one it does not, must issue exactly those writes (key, value,
 * EX and NX). A field added to the lookup's result, or a change to the cache's options, fails here.
 *
 * Faked: the process boundaries only (the cache cluster, every key a miss; the replica, answering the
 * lookup statement).
 */

type Write = {
  key: string;
  ex: number;
  nx: boolean;
  value: Record<string, unknown>;
};
const golden = JSON.parse(
  readFileSync(
    path.resolve(
      __dirname,
      '../../../../apps/feed-go/testdata/golden/remix-gallery/writes/hosts.json'
    ),
    'utf8'
  )
) as { writtenAt: string; writes: Write[] };

const kysely = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn() }));
vi.mock('~/server/db/kyselyDb.lazy', async () =>
  (await import('~/test-utils/kysely-raw-fake')).fakeKyselyDbLazy(kysely.read, kysely.write)
);

const { getRemixGalleryHostsWithEntries } = await import(
  '~/server/services/remix-gallery-hosts.cache'
);

/** A golden value with its `{ $date }` markers as Dates. */
const revive = (value: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(value).map(([k, v]) =>
      v && typeof v === 'object' && '$date' in v
        ? [k, new Date((v as { $date: string }).$date)]
        : [k, v]
    )
  );

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(golden.writtenAt));
  redisMock.redis.packed.mGet.mockImplementation(async (keys: string[]) => keys.map(() => null));
  // The lookup (queryHostsWithEntries): of the two misses, only 300 has a placement.
  kysely.read.mockImplementation(async (_strings: readonly string[], ...values: unknown[]) => {
    const ids = values.find(Array.isArray) as number[];
    return ids.filter((id) => id === 300).map((hostId) => ({ hostId }));
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('feed-go remix-gallery hosts write-back golden: the real fill', () => {
  it('writes exactly the golden writes for a found and a not-found miss', async () => {
    expect(golden.writes.map((w) => w.key).sort()).toEqual([
      'packed:caches:remix-gallery-hosts:300',
      'packed:caches:remix-gallery-hosts:400',
    ]);

    const found = await getRemixGalleryHostsWithEntries([300, 400]);
    expect([...found]).toEqual([300]); // positive control: the lookup ran and answered

    const writes = redisMock.redis.packed.set.mock.calls.map((call: unknown[]) => {
      const [key, value, options] = call as [
        string,
        Record<string, unknown>,
        { EX?: number; NX?: boolean }
      ];
      return { key, value, order: Object.keys(value), options }; // order: the key order msgpackr packs
    });
    expect(
      writes.sort((a: { key: string }, b: { key: string }) => a.key.localeCompare(b.key))
    ).toEqual(
      golden.writes
        .map((w) => ({
          key: w.key,
          value: revive(w.value),
          order: Object.keys(w.value),
          options: { EX: w.ex, NX: w.nx },
        }))
        .sort((a, b) => a.key.localeCompare(b.key))
    );
  });
});
