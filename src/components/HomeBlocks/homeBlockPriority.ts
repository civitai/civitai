import { HomeBlockType } from '~/shared/utils/prisma/enums';

/** Home block types that open with a grid of cards. */
const CARD_BLOCK_TYPES: ReadonlySet<HomeBlockType> = new Set([
  HomeBlockType.Collection,
  HomeBlockType.FeaturedCollections,
  HomeBlockType.Feed,
  HomeBlockType.FeaturedModelVersion,
]);

/**
 * The home page's first block of cards, whose first cards are the ones on screen at first paint;
 * -1 when no block has cards. Only that block's cards get `priority`.
 */
export function firstCardBlockIndex(
  blocks: {
    type: HomeBlockType;
    metadata?: { collection?: { treeFarm?: boolean } | null } | null;
  }[]
) {
  return blocks.findIndex(
    (block) =>
      CARD_BLOCK_TYPES.has(block.type) &&
      // An event's banner rides on a collection block but shows no cards.
      !block.metadata?.collection?.treeFarm
  );
}

/** Kept small: every priority image competes with the others for bandwidth. */
export const HOME_BLOCK_PRIORITY_ITEMS = 4;

/** Whether the card at `index` in a block gets `priority`; `blockPriority` is the page's choice. */
export function isHomeBlockPriorityItem(blockPriority: boolean | undefined, index: number) {
  return !!blockPriority && index < HOME_BLOCK_PRIORITY_ITEMS;
}

/**
 * How many home blocks to mount: the first block of cards and at least two blocks up front, then
 * one more each time the reader nears the end (`nearBlocks`). Mounting every block at once loads
 * all their cards and images before the first scroll, which stalls a phone.
 */
export function homeBlocksToMount(nearBlocks: number, priorityBlockIndex: number) {
  return Math.max(nearBlocks, priorityBlockIndex + 1, 2);
}
