import { useEffect } from 'react';
import { create } from 'zustand';

/**
 * The placements to ring, as one list per view that asked (a `?placements=` link, or Civchan's list
 * on the event page). A list per holder, not one set: a routed dialog mounts a second ImageDetail2
 * that reads the same query, and its unmount must not take the page's ring with it
 * (sticker-reveal.store.ts has the same two-instance case).
 */
export const useStickerHighlightStore = create<{ held: ReadonlyArray<readonly number[]> }>(() => ({
  held: [],
}));

/** Rings `ids` while the calling view is mounted, or until it asks for others. */
export function useStickerHighlight(ids: number[]) {
  const key = ids.join(',');
  useEffect(() => {
    if (!key) return;
    const mine = key.split(',').map(Number);
    useStickerHighlightStore.setState((s) => ({ held: [...s.held, mine] }));
    return () =>
      useStickerHighlightStore.setState((s) => ({ held: s.held.filter((h) => h !== mine) }));
  }, [key]);
}

export const isStickerHighlighted = (held: ReadonlyArray<readonly number[]>, id: number) =>
  held.some((ids) => ids.includes(id));
