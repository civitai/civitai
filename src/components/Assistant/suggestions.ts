import { useEffect, useSyncExternalStore } from 'react';
import type { ChatExample } from '@civitai/components-chat/civitai-chat';

const offered = new Set<readonly ChatExample[]>();
const listeners = new Set<() => void>();
let snapshot: readonly ChatExample[] = [];
const none: readonly ChatExample[] = [];

function changed() {
  snapshot = [...offered].flat();
  listeners.forEach((listener) => listener());
}

/** Starting points an empty CivBot chat offers while the component is mounted. Keep `suggestions` the same array between renders. */
export function useSiteSuggestions(suggestions: readonly ChatExample[]) {
  useEffect(() => {
    offered.add(suggestions);
    changed();
    return () => {
      offered.delete(suggestions);
      changed();
    };
  }, [suggestions]);
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** What the page suggests right now. */
export function usePageSuggestions(): readonly ChatExample[] {
  return useSyncExternalStore(
    subscribe,
    () => snapshot,
    () => none
  );
}
