import { ImageSort } from '~/server/common/enums';

/**
 * The image feed's Hot sort is behind the `imageHotSort` flag. The sort menu withholds it, but
 * the sort is a plain input: an open tab, a saved filter or a shared link still sends it after
 * the flag is turned off. Such a request is served as Most Reactions, the sort the menu falls
 * back to, rather than refused: the link keeps working and nothing is written back.
 */
export function withHotSortGate<T extends { sort?: string }>(
  input: T,
  features: { imageHotSort?: boolean }
): T {
  if (input.sort !== ImageSort.Hot || features.imageHotSort) return input;
  return { ...input, sort: ImageSort.MostReactions };
}
