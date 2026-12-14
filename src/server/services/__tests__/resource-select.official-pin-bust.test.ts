import { beforeEach, describe, expect, it } from 'vitest';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { REDIS_KEYS } from '~/server/redis/client';

/**
 * officialPinRecordsCache's busts: feed-go reads its entries, and a bust's debounce marker is what
 * hands feed-go's pinned page back (and keeps Node from caching inside the window). A takedown or a
 * hold busts the named models that are official; an image block busts every official model.
 */

const { bustAllOfficialPinRecords, bustOfficialPinRecords } = await import(
  '~/server/services/official-pin-bust'
);

const official = [
  { id: 10, type: 'Checkpoint' },
  { id: 20, type: 'LORA' },
  { id: 30, type: 'Checkpoint' },
];

const markers = () =>
  redisMock.redis.packed.set.mock.calls
    .filter(([key]) => String(key).startsWith(`${REDIS_KEYS.CACHES.RESOURCE_SELECT_OFFICIAL_PIN}:`))
    .map(([key, value, options]) => ({ key, value, options }));

const marker = (id: number) => ({
  key: `${REDIS_KEYS.CACHES.RESOURCE_SELECT_OFFICIAL_PIN}:${id}`,
  value: { id, debounce: true },
  options: { EX: 10 },
});

beforeEach(() => {
  redisMock.redis.packed.set.mockReset().mockImplementation(async () => 'OK');
  // getOfficialModelIds' fetchThroughCache entry, fresh.
  redisMock.redis.packed.get.mockImplementation(async (key: string) =>
    key === REDIS_KEYS.CACHES.OFFICIAL_MODELS ? { data: official, cachedAt: Date.now() } : null
  );
});

describe('official-pin record busts', () => {
  it('busts only the named models that are official', async () => {
    await bustOfficialPinRecords([5, 30, 10, 99]);
    expect(markers()).toEqual([marker(30), marker(10)]);
  });

  it('writes nothing when none of the models is official', async () => {
    await bustOfficialPinRecords([5, 99]);
    await bustOfficialPinRecords([]);
    expect(markers()).toEqual([]);
  });

  it('never throws: a failed bust leaves the records to the ttl', async () => {
    redisMock.redis.packed.set.mockReset().mockRejectedValue(new Error('cluster down'));
    await expect(bustOfficialPinRecords([10])).resolves.toBeUndefined();
    await expect(bustAllOfficialPinRecords()).resolves.toBeUndefined();
  });

  it('writes nothing without the official list cached (no page has read the pin since)', async () => {
    redisMock.redis.packed.get.mockImplementation(async () => null);
    await bustOfficialPinRecords([5, 30]);
    await bustAllOfficialPinRecords();
    expect(markers()).toEqual([]);
  });

  it('busts every official model for an image block', async () => {
    await bustAllOfficialPinRecords();
    expect(markers()).toEqual([marker(10), marker(20), marker(30)]);
  });
});
