import { useEffect, useRef } from 'react';

type LastViewed = Date | string | null | undefined;

// The settings cache moves `cosmeticStoreLastViewed` to "now" optimistically the moment the shop
// page records the visit, which would switch every NEW tag off during that same visit. The shop
// page pins the value it found for as long as it is mounted; the items read the pin.
let visit: { value: LastViewed } | null = null;

/**
 * `live` is the value in the settings cache; the return is what NEW should be measured against.
 * A hook with `startsVisit` pins `live` once `ready`, and releases it on unmount so the next visit
 * pins the moved value. Every other caller reads the pin while one exists, else `live`.
 */
export function useVisitPinnedLastViewed(
  live: LastViewed,
  { startsVisit, ready }: { startsVisit: boolean; ready: boolean }
): LastViewed {
  const pinned = useRef<{ value: LastViewed } | null>(null);
  if (startsVisit && !pinned.current && ready) {
    pinned.current = { value: live };
    visit = pinned.current;
  }
  useEffect(() => {
    if (!startsVisit) return;
    // Strict mode runs the cleanup and then the effect again on the same instance.
    if (pinned.current) visit = pinned.current;
    return () => {
      visit = null;
    };
  }, [startsVisit]);

  return visit ? visit.value : live;
}
