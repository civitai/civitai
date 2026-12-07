import { arrayMove } from '@dnd-kit/sortable';
import { folderItemKey } from '~/components/Profile/Folders/folder.utils';
import type { FolderItemRef } from '~/server/services/profile-folder-reads.service';

export type ShowcaseStagedItem = FolderItemRef & { collectionItemId?: number; showcased: boolean };

/** The showcased items lead the list, in card order; the rest keep their order after them. */
const withShowcaseFirst = <T extends ShowcaseStagedItem>(items: T[]) => [
  ...items.filter((item) => item.showcased),
  ...items.filter((item) => !item.showcased),
];

/** Showcased, the item goes to the card's end; un-showcased, right after the card's items. */
export function toggleShowcased<T extends ShowcaseStagedItem>(items: T[], target: T): T[] {
  const rest = withShowcaseFirst(items.filter((item) => item !== target));
  const at = rest.filter((item) => item.showcased).length;
  return [...rest.slice(0, at), { ...target, showcased: !target.showcased }, ...rest.slice(at)];
}

/** Moves a card item to where another card item is; keys are `folderItemKey`s. */
export function moveShowcased<T extends ShowcaseStagedItem>(
  items: T[],
  fromKey: string,
  toKey: string
): T[] {
  const list = withShowcaseFirst(items);
  const from = list.findIndex((item) => item.showcased && folderItemKey(item) === fromKey);
  const to = list.findIndex((item) => item.showcased && folderItemKey(item) === toKey);
  return from > -1 && to > -1 ? arrayMove(list, from, to) : list;
}

/** The card's saved items in card order, as `setShowcase` takes them. */
export const showcaseIds = (items: ShowcaseStagedItem[]) =>
  items.flatMap((item) =>
    item.showcased && item.collectionItemId != null ? [item.collectionItemId] : []
  );
