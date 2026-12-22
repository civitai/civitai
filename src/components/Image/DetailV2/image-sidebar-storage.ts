import { readLocalStorageValue } from '@mantine/hooks';

/** Where a `CollapsibleCard` remembers whether it is open. */
export const collapsibleCardStorageKey = (storageKey: string) =>
  `image-detail-section:${storageKey}`;

/** Generation data's `CollapsibleCard` storage key. */
export const GENERATION_DATA_CARD_KEY = 'generation-data';

/** `VotableTags`' site-wide "show all tags" choice. */
export const SHOW_ALL_TAGS_KEY = 'showAllTags';

/** "How it was made"'s `CollapsibleCard` storage key. */
export const HOW_MADE_CARD_KEY = 'how-made';

/** Until the reader folds "How it was made", it starts as they left Generation data, which it replaces. */
export function howMadeDefaultOpen() {
  return readLocalStorageValue({
    key: collapsibleCardStorageKey(GENERATION_DATA_CARD_KEY),
    defaultValue: true,
  });
}

/** The tags card's `CollapsibleCard` storage key. */
export const TAGS_CARD_KEY = 'tags';
