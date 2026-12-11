import { beforeEach, describe, expect, it, vi } from 'vitest';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { HomeBlockType } from '~/shared/utils/prisma/enums';

/**
 * A CosmeticShop block whose section has nothing to show: `getHomeBlockData` answers null for it,
 * the same for every viewer. That answer is kept in the shared entry like a full one, so the
 * section is built once per TTL instead of on every request (before, it never left the miss tier
 * and its entry never existed).
 */

vi.mock('~/server/redis/fail-open-log', () => ({ logSysRedisFailOpen: vi.fn() }));

import {
  getHomeBlockCached,
  resetHomeBlockL1ForTests,
} from '~/server/services/home-block-cache.service';
import type { HomeBlockSource } from '~/server/services/home-block-cache.service';

// The source is passed in (`HomeBlockSource`), so the test hands it a builder directly.
const getHomeBlockData = vi.fn();
const homeBlockSource = {
  getHomeBlockData,
  resolveHomeBlockMetadata: vi.fn(async () => ({})),
} as unknown as HomeBlockSource;

// A fake Redis: values go through a JSON round trip, as a real store's encode/decode would.
const store = new Map<string, string>();
const packedGet = redisMock.redis.packed.get;
const packedSet = redisMock.redis.packed.set;

const SECTION_ID = 23;
const shopMetadata = { cosmeticShopSection: { id: SECTION_ID, maxItems: 6 } };
const shopRow = (id: number, userId: number, index: number) => ({
  id,
  userId,
  index,
  sourceId: null,
  type: HomeBlockType.CosmeticShop,
  metadata: shopMetadata,
});

async function serve(row: ReturnType<typeof shopRow>, domain?: 'green') {
  const tiers: string[] = [];
  const block = await getHomeBlockCached(
    row as never,
    domain,
    shopMetadata as never,
    homeBlockSource,
    (tier) => tiers.push(tier)
  );
  return { block, tiers };
}

beforeEach(() => {
  vi.clearAllMocks();
  store.clear();
  packedGet.mockImplementation(async (key: string) =>
    store.has(key) ? JSON.parse(store.get(key) as string) : null
  );
  packedSet.mockImplementation(async (key: string, value: unknown) => {
    store.set(key, JSON.stringify(value));
    return 'OK';
  });
  getHomeBlockData.mockResolvedValue(null);
  resetHomeBlockL1ForTests(() => false);
});

describe('getHomeBlockCached for an empty CosmeticShop section', () => {
  it('builds the section once and serves the next call from the shared entry', async () => {
    const first = await serve(shopRow(101, -1, 4));
    const second = await serve(shopRow(101, -1, 4));

    expect(first.tiers).toEqual(['miss']);
    expect(second.tiers).toEqual(['redis']);
    expect(getHomeBlockData).toHaveBeenCalledTimes(1);
  });

  it('writes the entry under the section key, with the 3 minute TTL', async () => {
    await serve(shopRow(101, -1, 4), 'green');

    expect(packedSet).toHaveBeenCalledTimes(1);
    expect(packedSet).toHaveBeenCalledWith(
      'packed:home-blocks:CosmeticShop:23:green',
      expect.anything(),
      { EX: 180 }
    );
  });

  it('stores an object with no section, and a hit answers what the miss answered', async () => {
    const miss = await serve(shopRow(101, -1, 4));

    const stored = JSON.parse(store.get('packed:home-blocks:CosmeticShop:23:unscoped') as string);
    expect(stored).toEqual({
      id: 101,
      userId: -1,
      index: 4,
      sourceId: null,
      type: 'CosmeticShop',
      metadata: shopMetadata,
    });

    const hit = await serve(shopRow(101, -1, 4));
    expect(hit.block).toEqual(miss.block);
    expect(hit.block).not.toHaveProperty('cosmeticShopSection');
  });

  it('a hit carries the calling row, not the row that filled the entry', async () => {
    await serve(shopRow(101, -1, 4));
    const other = await serve(shopRow(202, 7, 9));

    expect(other.tiers).toEqual(['redis']);
    expect(other.block).toMatchObject({ id: 202, userId: 7, index: 9 });
  });
});

// Invariant guard (held before this change too): only the shop's null is kept. A Leaderboard that
// builds to null is still built again on the next call.
describe('a null from another type', () => {
  it('is not written to the shared entry', async () => {
    const row = {
      id: 4,
      userId: -1,
      sourceId: null,
      type: HomeBlockType.Leaderboard,
      metadata: {},
    };
    await getHomeBlockCached(row as never, undefined, {}, homeBlockSource);
    await getHomeBlockCached(row as never, undefined, {}, homeBlockSource);

    expect(packedSet).not.toHaveBeenCalled();
    expect(getHomeBlockData).toHaveBeenCalledTimes(2);
  });
});
