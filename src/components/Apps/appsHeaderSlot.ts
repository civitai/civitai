import { createContext, useContext } from 'react';

/**
 * The element at the right of an `/apps/*` page's title row, when the page asked
 * `AppsPageLayout` for one (`workspace`). A body that owns controls belonging in the header (the
 * App Assistant's app switcher) portals them here, so they share the title's row instead of
 * taking a row of their own. `null` outside such a layout, and until the slot has mounted: the
 * body then renders those controls in place.
 */
export const AppsHeaderSlotContext = createContext<HTMLElement | null>(null);

export function useAppsHeaderSlot(): HTMLElement | null {
  return useContext(AppsHeaderSlotContext);
}
