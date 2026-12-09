import { ImageSort } from '~/server/common/enums';

/**
 * `sort` is a plain input: an open tab, a saved filter or a shared link sends Hot whatever the
 * menu offers. With `imageHotSort` off it is served as Most Reactions, the menu's own fallback.
 */
export function withHotSortGate<T extends { sort?: string }>(
  input: T,
  features: { imageHotSort?: boolean }
): T {
  if (input.sort !== ImageSort.Hot || features.imageHotSort) return input;
  return { ...input, sort: ImageSort.MostReactions };
}

/**
 * For a reader with no Hot order, whatever the flag says. Takes the raw input too, so anything that
 * is not an object with `sort: 'Hot'` passes untouched.
 */
export function withoutHotSort<T>(input: T): T {
  if (!input || typeof input !== 'object' || (input as { sort?: unknown }).sort !== ImageSort.Hot)
    return input;
  return { ...input, sort: ImageSort.MostReactions };
}
