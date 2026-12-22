import { describe, expect, test } from 'vitest';
import {
  firstCardBlockIndex,
  HOME_BLOCK_PRIORITY_ITEMS,
  homeBlocksToMount,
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
    const length = HOME_BLOCK_PRIORITY_ITEMS + 3;
    const flags = (blockPriority?: boolean) =>
      Array.from({ length }, (_, i) => isHomeBlockPriorityItem(blockPriority, i));
    const expected = Array.from({ length }, (_, i) => i < HOME_BLOCK_PRIORITY_ITEMS);
    expect(flags(true)).toEqual(expected);
    expect(flags(false)).toEqual(expected.map(() => false));
    expect(flags(undefined)).toEqual(expected.map(() => false));
  });
});

describe('homeBlocksToMount', () => {
  // Mirrors the home page: the sentinel bumps nearBlocks to one past what is mounted.
  const mountSteps = (priorityBlockIndex: number, total: number) => {
    let near = 0;
    const steps = [homeBlocksToMount(near, priorityBlockIndex)];
    while (steps[steps.length - 1] < total) {
      near = homeBlocksToMount(near, priorityBlockIndex) + 1;
      steps.push(homeBlocksToMount(near, priorityBlockIndex));
    }
    return steps;
  };

  test('mounts two blocks up front, then one per sentinel hit until all are mounted', () => {
    expect(mountSteps(0, 5)).toEqual([2, 3, 4, 5]);
    expect(mountSteps(-1, 3)).toEqual([2, 3]);
  });

  test('always mounts through the first block of cards up front', () => {
    expect(mountSteps(3, 6)).toEqual([4, 5, 6]);
  });
});
