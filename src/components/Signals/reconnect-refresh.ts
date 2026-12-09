type VisibilityDocument = Pick<
  Document,
  'visibilityState' | 'addEventListener' | 'removeEventListener'
>;

type Invalidatable = { invalidate: () => unknown };

/** The queries a signal reconnect refreshes (a slice of `trpc.useUtils()`). */
export type ReconnectRefreshTargets = {
  buzz: { getBuzzAccount: Invalidatable };
  system: { getSiteStatus: Invalidatable };
  orchestrator: { queryGeneratedImages: Invalidatable };
};

/**
 * Runs a refresh now if the tab can be seen, or once it next becomes visible if it is hidden.
 *
 * A hidden tab shows nobody the data a refetch would bring, and it gets the same refetch on the
 * way back. Deferred calls coalesce: however many arrive while hidden, the latest one runs once.
 */
export function createRunWhenVisible(doc: VisibilityDocument) {
  let pending: (() => void) | undefined;

  const onVisibilityChange = () => {
    if (doc.visibilityState === 'hidden' || !pending) return;
    const run = pending;
    pending = undefined;
    doc.removeEventListener('visibilitychange', onVisibilityChange);
    run();
  };

  return {
    run(fn: () => void) {
      if (doc.visibilityState !== 'hidden') {
        fn();
        return;
      }
      if (!pending) doc.addEventListener('visibilitychange', onVisibilityChange);
      pending = fn;
    },
    /** Drops a deferred call without running it. */
    dispose() {
      pending = undefined;
      doc.removeEventListener('visibilitychange', onVisibilityChange);
    },
  };
}

/**
 * What a genuine signal reconnect refreshes, once its jittered delay has passed.
 *
 * - The buzz balance has no poll; its only live source is the `BuzzUpdate` push, so a push lost
 *   during even a short blip would stick. It is refreshed after every reconnect, whatever the
 *   disconnect length. The footer status dot has no poll either, and is refreshed with it.
 * - Both wait for the tab to be visible (`runWhenVisible`). The signals worker is shared, so
 *   every reconnect reaches every open tab, and a background tab refetched them for nobody. A
 *   hidden tab refetches both as it comes back into view, so nothing a lost push skipped stays
 *   wrong on screen.
 * - The generation queue self-heals via its own poll, so it is refreshed only after a long
 *   disconnect, and that refresh is not held back.
 */
export function refreshAfterReconnect(
  utils: ReconnectRefreshTargets,
  {
    longDisconnect,
    runWhenVisible,
  }: { longDisconnect: boolean; runWhenVisible: (fn: () => void) => void }
) {
  // BASE BEHAVIOUR (red-at-base commit): refreshes immediately whatever the visibility.
  void runWhenVisible;
  utils.buzz.getBuzzAccount.invalidate();
  utils.system.getSiteStatus.invalidate();
  if (longDisconnect) utils.orchestrator.queryGeneratedImages.invalidate();
}
