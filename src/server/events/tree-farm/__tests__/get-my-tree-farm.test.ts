import { beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { getMyTreeFarm } from '~/server/events/tree-farm/tree-farm.service';

/** What a card needs to draw an ornament comes from the Cosmetic row; anything unusable reads null. */
beforeEach(() => {
  dbMock.dbWrite.$queryRaw.mockReset();
});

describe('getMyTreeFarm', () => {
  it('returns name and the drawable fields of each ornament, null for a missing or non-string one', async () => {
    dbMock.dbWrite.$queryRaw.mockResolvedValueOnce([
      {
        cosmeticId: 1,
        name: 'Plain bauble',
        data: { url: 'a.png', shape: 'bauble', color: 'red', tier: 'rare' },
        starter: true,
        hungToday: false,
      },
      {
        cosmeticId: 2,
        name: 'Odd',
        data: { url: 7, shape: 'egg' },
        starter: false,
        hungToday: true,
      },
      { cosmeticId: 3, name: 'Bare', data: null, starter: false, hungToday: false },
    ] as never);

    const res = await getMyTreeFarm(5);

    expect(res.starterCosmeticId).toBe(1);
    expect(res.readyToday).toBe(2);
    expect(res.ornaments).toEqual([
      {
        cosmeticId: 1,
        name: 'Plain bauble',
        url: 'a.png',
        shape: 'bauble',
        color: 'red',
        tier: 'rare',
        hungToday: false,
      },
      {
        cosmeticId: 2,
        name: 'Odd',
        url: null,
        shape: 'egg',
        color: null,
        tier: null,
        hungToday: true,
      },
      {
        cosmeticId: 3,
        name: 'Bare',
        url: null,
        shape: null,
        color: null,
        tier: null,
        hungToday: false,
      },
    ]);
  });
});
