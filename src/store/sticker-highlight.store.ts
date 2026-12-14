import { useEffect } from 'react';
import { create } from 'zustand';

/**
 * The placements a link asked to have ringed (`?placements=`), for as long as the view that read it
 * is mounted. A store rather than a prop: the overlay sits three components below the page that
 * reads the query.
 */
export const useStickerHighlightStore = create<{ ids: ReadonlySet<number> }>(() => ({
  ids: new Set(),
}));

/** Rings `ids` while the calling view is mounted. */
export function useStickerHighlightParam(ids: number[]) {
  const key = ids.join(',');
  useEffect(() => {
    if (!key) return;
    useStickerHighlightStore.setState({ ids: new Set(key.split(',').map(Number)) });
    return () => useStickerHighlightStore.setState({ ids: new Set() });
  }, [key]);
}
