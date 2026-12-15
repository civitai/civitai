import { describe, expect, test } from 'vitest';
import {
  firstCardBlockIndex,
  HOME_BLOCK_PRIORITY_ITEMS,
  isHomeBlockPriorityItem,
} from '~/components/HomeBlocks/homeBlockPriority';
import { HomeBlockType } from '~/shared/utils/prisma/enums';

describe('firstCardBlockIndex', () => {
  test('skips blocks without cards, and the event banner that rides on a collection block', () => {
    expect(
      firstCardBlockIndex([
        { type: HomeBlockType.Collection, metadata: { collection: { treeFarm: true } } },
        { type: HomeBlockType.Leaderboard },
        { type: HomeBlockType.Social },
        { type: HomeBlockType.Collection, metadata: { collection: {} } },
        { type: HomeBlockType.Feed },
      ])
    ).toBe(3);
  });

  test.each([
    HomeBlockType.Collection,
    HomeBlockType.FeaturedCollections,
    HomeBlockType.Feed,
    HomeBlockType.FeaturedModelVersion,
  ])('a %s block has cards', (type) => {
    expect(firstCardBlockIndex([{ type: HomeBlockType.Event }, { type }])).toBe(1);
  });

  test('no block of cards: -1, so no block is priority', () => {
    expect(
      firstCardBlockIndex([{ type: HomeBlockType.Event }, { type: HomeBlockType.CosmeticShop }])
    ).toBe(-1);
  });
});

describe('isHomeBlockPriorityItem', () => {
  test('only the first cards of a priority block', () => {
    const flags = (blockPriority?: boolean) =>
      Array.from({ length: 7 }, (_, i) => isHomeBlockPriorityItem(blockPriority, i));
    expect(HOME_BLOCK_PRIORITY_ITEMS).toBe(4);
    expect(flags(true)).toEqual([true, true, true, true, false, false, false]);
    expect(flags(false)).toEqual([false, false, false, false, false, false, false]);
    expect(flags(undefined)).toEqual([false, false, false, false, false, false, false]);
  });
});
