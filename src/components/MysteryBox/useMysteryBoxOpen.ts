import { useReducedMotion } from '@mantine/hooks';
import { useEffect, useRef, useState } from 'react';
import { useMutateCosmeticShop } from '~/components/CosmeticShop/cosmetic-shop.util';
import { refreshHeldCosmetics } from '~/components/Cosmetics/cosmetics.util';
import type {
  MysteryBoxOpenResult,
  MysteryBoxSource,
  MysteryBoxView,
} from '~/components/MysteryBox/mystery-box.utils';
import {
  afterHeldOpen,
  afterOpen,
  boxEventOf,
  boxNoun,
} from '~/components/MysteryBox/mystery-box.utils';
import { showErrorNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

/**
 * Where a buy-and-open is. The reward is drawn and granted by the end of `opening`; everything after
 * is the show, and closing it loses nothing.
 */
export type OpenPhase =
  | 'idle'
  | 'buying'
  | 'opening'
  | 'shaking'
  | 'glowing'
  | 'lidOff'
  | 'revealed';

/** The open and the purchase refuse a box edited since the viewer was shown its odds. */
const isBoxChangedError = (error: unknown) =>
  /contents changed/i.test((error as { message?: unknown } | null)?.message?.toString() ?? '');

// How long each beat of the show lasts, in ms.
const SHOW = { shaking: 1000, glowing: 500, lidOff: 450 } as const;

/** The most boxes one "Open all" opens; each is its own request, one after another. */
export const OPEN_ALL_MAX = 10;

export function useMysteryBoxViews(source: MysteryBoxSource) {
  const forEvent = trpc.mysteryBox.getForEvent.useQuery(
    { event: 'event' in source ? source.event : '' },
    { enabled: 'event' in source }
  );
  const held = trpc.mysteryBox.getHeld.useQuery(undefined, { enabled: 'inventory' in source });
  const forSeller = trpc.mysteryBox.getForSeller.useQuery(
    { sellerId: 'seller' in source ? source.seller : 1 },
    { enabled: 'seller' in source }
  );
  const query = 'event' in source ? forEvent : 'seller' in source ? forSeller : held;
  return { views: query.data as MysteryBoxView[] | undefined, isLoading: query.isLoading };
}

/**
 * Buys and opens a mystery box, or opens one already held, then plays the reveal. The purchase is
 * the shop's own (its intent key, its refusals); the open names the version the viewer was shown.
 */
export function useMysteryBoxOpen(source: MysteryBoxSource) {
  const utils = trpc.useUtils();
  const reduceMotion = useReducedMotion();
  const { purchaseShopItem } = useMutateCosmeticShop();
  const openMutation = trpc.mysteryBox.open.useMutation();
  const [phase, setPhase] = useState<OpenPhase>('idle');
  const [result, setResult] = useState<MysteryBoxOpenResult>();
  // An "Open all": every result, shown together.
  const [results, setResults] = useState<MysteryBoxOpenResult[]>([]);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  // Mid purchase or open. The show after it can be skipped or followed by another.
  const busy = phase === 'buying' || phase === 'opening';
  // Closing the modal stops an open-all between boxes; the rest stay held.
  const mounted = useRef(false);
  useEffect(() => {
    // Set on every mount: StrictMode mounts, cleans up, then mounts again.
    mounted.current = true;
    return () => {
      mounted.current = false;
      timers.current.forEach(clearTimeout);
    };
  }, []);

  // checkNotifications is never refetched (staleTime: Infinity), so the menu badge is patched here.
  const addToUnopenedCount = (change: number) =>
    utils.user.checkNotifications.setData(
      undefined,
      (counts) => counts && { ...counts, unopenedBoxes: Math.max(0, counts.unopenedBoxes + change) }
    );
  const patchViews = (
    patch: (views: MysteryBoxView[] | undefined) => MysteryBoxView[] | undefined
  ) => {
    if ('event' in source) utils.mysteryBox.getForEvent.setData({ event: source.event }, patch);
    else if ('seller' in source)
      utils.mysteryBox.getForSeller.setData({ sellerId: source.seller }, patch);
  };
  /** `guaranteeBoxItemId`: a pack's first box, which owes a guaranteed draw until it is opened. */
  const recordPurchase = (
    boxDefinitionId: number,
    boxItemIds: string[],
    blue: boolean,
    guaranteeBoxItemId?: string
  ) => {
    patchViews((views) =>
      views?.map((current) => {
        // The Blue allowance is the buyer's for the day, across boxes.
        const view =
          blue && current.listing?.dailyBlue
            ? { ...current, listing: { ...current.listing, dailyBlue: { usedToday: true } } }
            : current;
        if (view.boxDefinitionId !== boxDefinitionId) return view;
        const added = boxItemIds.filter((id) => !view.heldBoxItemIds.includes(id));
        if (!added.length) return view;
        const pack = view.packListing;
        return {
          ...view,
          heldBoxItemIds: [...view.heldBoxItemIds, ...added],
          packListing:
            pack && guaranteeBoxItemId && added.includes(guaranteeBoxItemId)
              ? {
                  ...pack,
                  owedGuaranteeBoxItemIds: [...pack.owedGuaranteeBoxItemIds, guaranteeBoxItemId],
                }
              : pack,
        };
      })
    );
    addToUnopenedCount(boxItemIds.length);
    void utils.mysteryBox.getHeld.invalidate();
  };
  // Write the modal's own read, don't refetch: a lagging replica could still answer "unopened". The
  // other page's read is invalidated, not written, since a write marks it fresh.
  const writeOpened = (view: MysteryBoxView, opened: MysteryBoxOpenResult) => {
    const isThisBox = (other: MysteryBoxView) => other.boxDefinitionId === view.boxDefinitionId;
    if ('event' in source || 'seller' in source)
      patchViews((views) =>
        views?.map((other) => (isThisBox(other) ? afterOpen(other, opened) : other))
      );
    else
      utils.mysteryBox.getHeld.setData(undefined, (views) =>
        views?.map((other) => (isThisBox(other) ? afterHeldOpen(other, opened) : other))
      );
  };
  const recordOpen = (view: MysteryBoxView, opened: MysteryBoxOpenResult) => {
    const event = boxEventOf(source, view);
    writeOpened(view, opened);
    if ('event' in source || 'seller' in source) void utils.mysteryBox.getHeld.invalidate();
    else if (event) void utils.mysteryBox.getForEvent.invalidate({ event });
    addToUnopenedCount(-1);
    void utils.mysteryBox.getOpenings.invalidate();
    void refreshHeldCosmetics(utils);
    // Hat lists are not in refreshHeldCosmetics, but a held hat box still opens after its event,
    // and the client never refetches those lists on its own (staleTime: Infinity).
    if (event && boxNoun(view, event) === 'hat') {
      void utils.event.getMyHats.invalidate({ event });
      void utils.hatTurf.getMyStickerHats.invalidate({ event });
    }
  };
  const refresh = () =>
    'event' in source
      ? utils.mysteryBox.getForEvent.invalidate({ event: source.event })
      : 'seller' in source
      ? utils.mysteryBox.getForSeller.invalidate({ sellerId: source.seller })
      : utils.mysteryBox.getHeld.invalidate();

  const playShow = () => {
    if (reduceMotion) return setPhase('revealed');
    setPhase('shaking');
    let at = 0;
    for (const [next, after] of [
      ['glowing', SHOW.shaking],
      ['lidOff', SHOW.glowing],
      ['revealed', SHOW.lidOff],
    ] as const) {
      at += after;
      timers.current.push(setTimeout(() => setPhase(next), at));
    }
  };

  const showOpenFailed = (error: unknown, opened = 0, afterRefresh?: () => void) => {
    void refresh().then(afterRefresh);
    const some = opened > 0 ? `Opened ${opened}. ` : '';
    showErrorNotification(
      isBoxChangedError(error)
        ? {
            title: 'The contents changed',
            error: error as Error,
            reason: `${some}Here are the new odds. Your box is safe and still unopened.`,
          }
        : {
            title: 'Your box is safe',
            error: error as Error,
            reason:
              some +
              ('inventory' in source
                ? 'It stays with you, unopened. Try opening it again.'
                : 'It stays with you, unopened. Open it again from your Inventory.'),
          }
    );
  };

  const open = async (view: MysteryBoxView, boxItemId: string) => {
    setResults([]);
    setPhase('opening');
    try {
      const opened = await openMutation.mutateAsync({ boxItemId, expectedVersion: view.version });
      setResult(opened);
      recordOpen(view, opened);
      playShow();
      return opened;
    } catch (error) {
      setPhase('idle');
      showOpenFailed(error);
    }
  };

  /**
   * Opens up to OPEN_ALL_MAX boxes, one request at a time (opens share a per-user in-flight limit),
   * then plays one show for all of them. A failure stops the run: what opened is shown, the rest
   * stay held.
   */
  const openMany = async (view: MysteryBoxView, boxItemIds: string[]) => {
    setResult(undefined);
    setResults([]);
    setPhase('opening');
    const opened: MysteryBoxOpenResult[] = [];
    for (const boxItemId of boxItemIds.slice(0, OPEN_ALL_MAX)) {
      if (!mounted.current) break;
      try {
        const one = await openMutation.mutateAsync({ boxItemId, expectedVersion: view.version });
        recordOpen(view, one);
        opened.push(one);
      } catch (error) {
        // The refetch reads a replica that can still list this run's boxes as held.
        showOpenFailed(error, opened.length, () => opened.forEach((one) => writeOpened(view, one)));
        break;
      }
    }
    if (!opened.length) return setPhase('idle');
    if (opened.length === 1) setResult(opened[0]);
    else setResults(opened);
    playShow();
    return opened;
  };

  /**
   * Buys one box and opens it, or with `pack` the view's pack and opens every box it granted, its
   * guaranteed box first. With `blue`, the one box all in Blue, under the daily allowance.
   */
  const buyAndOpen = async (
    view: MysteryBoxView,
    { pack = false, blue = false }: { pack?: boolean; blue?: boolean } = {}
  ) => {
    const listing = pack ? view.packListing : view.listing;
    if (!listing || busy) return;
    setResult(undefined);
    setPhase('buying');
    let bought;
    try {
      bought = await purchaseShopItem({
        shopItemId: listing.shopItemId,
        expectedUnitAmount: listing.unitAmount,
        expectedVersion: view.version,
        ...(blue ? { payWith: 'blue' as const } : {}),
      });
    } catch {
      // The shop's hook shows why. A changed box or price shows its new odds.
      setPhase('idle');
      void refresh();
      return;
    }
    if (!bought || !('kind' in bought) || bought.kind !== 'box') {
      // Bought under this intent already, and opened since: nothing to open here.
      setPhase('idle');
      void refresh();
      return;
    }
    const { boxItemId, boxItemIds } = bought;
    recordPurchase(view.boxDefinitionId, boxItemIds, blue, pack ? boxItemId : undefined);
    if (pack) return openMany(view, [boxItemId, ...boxItemIds.filter((id) => id !== boxItemId)]);
    return open(view, boxItemId);
  };

  const openHeld = async (view: MysteryBoxView, preferred?: string) => {
    const boxItemId =
      preferred && view.heldBoxItemIds.includes(preferred) ? preferred : view.heldBoxItemIds[0];
    if (!boxItemId || busy) return;
    setResult(undefined);
    return open(view, boxItemId);
  };

  const openAll = async (view: MysteryBoxView) => {
    if (!view.heldBoxItemIds.length || busy) return;
    return openMany(view, view.heldBoxItemIds);
  };

  const reset = () => {
    timers.current.forEach(clearTimeout);
    timers.current = [];
    setPhase('idle');
    setResult(undefined);
    setResults([]);
  };

  return { phase, result, results, buyAndOpen, openHeld, openAll, reset, busy };
}
