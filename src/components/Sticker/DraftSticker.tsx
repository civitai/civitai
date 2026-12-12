import {
  ActionIcon,
  Button,
  SegmentedControl,
  Slider,
  Text,
  Textarea,
  UnstyledButton,
} from '@mantine/core';
import { Popover, Tooltip } from '~/components/MantineOverlays';
import {
  IconAlertTriangleFilled,
  IconCopy,
  IconDropletHalf2,
  IconFlipVertical,
  IconMessage,
  IconTrash,
} from '@tabler/icons-react';
import clsx from 'clsx';
import type { ReactNode } from 'react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { BuzzTransactionButton } from '~/components/Buzz/BuzzTransactionButton';
import { EdgeImage } from '~/components/EdgeMedia/EdgeImage';
import { STICKER_EDITOR_ATTR } from '~/components/EmblaCarousel/watchTouchDrag';
import type { Gesture, StartGesture } from '~/components/Sticker/draft-gesture';
import { KNOB_OFFSET, knobBelowFor, knobGrab, rotate } from '~/components/Sticker/draft-gesture';
import {
  stickerAnchorOrigin,
  stickerAnchorTranslate,
  stickerAnchorVars,
  stickerPin,
} from '~/components/Sticker/sticker-pose-style';
import {
  besideChromePosition,
  intersectBoxes,
  placeButtonPosition,
} from '~/components/Sticker/place-button-position';
import { useMutateCosmeticShop } from '~/components/CosmeticShop/cosmetic-shop.util';
import {
  FREE_REVIEW_CAVEAT,
  freeOptionLabel,
  isPlacingFree,
} from '~/components/Sticker/free-offer';
import { payoutCopy, stickerPurchaseCopy } from '~/components/Sticker/payout-copy';
import { stickerArtworkStyle } from '~/components/Sticker/placement-appearance';
import { BESIDE_CHROME_Z, DRAFT_STICKER_Z } from '~/components/Sticker/placement-layers';
import { useCreateStickerPlacement } from '~/components/Sticker/placement.util';
import { purchaseCanBeRetriedFresh, useBuyStickerUses } from '~/components/Sticker/sticker.util';
import type { ResolvedSticker } from '~/components/Sticker/sticker.util';
import type { StickerTreatment } from '~/components/Sticker/treatments/sticker-treatments';
import { useAvailableBuzz } from '~/components/Buzz/useAvailableBuzz';
import {
  STICKER_COMMENT_MAX_LENGTH,
  STICKER_PLACEMENT_MIN_OPACITY,
  snapScaleOvershoot,
} from '~/shared/utils/sticker-placement';
import { stickerKeysRefusal, stickerKeysTrack } from '~/shared/utils/sticker-track-edit';
import { numberWithCommas } from '~/utils/number-helpers';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';
import type { DraftPurchase, StickerDraft } from '~/store/sticker-placement-draft.store';
import { pointerToSurfaceFraction, useDraftStoreHook } from '~/store/sticker-placement-draft.store';

/** Enough for the label and the currency badge at the smallest allowed sticker. */
const BUY_BUTTON_MIN_WIDTH = 132;

/**
 * Fixed, because the cluster is `w-max` and sized by its widest child — an
 * autosizing field would widen the whole thing as you type, and the cluster's
 * width feeds the overlap test that decides which side the button sits on.
 */
const NOTE_WIDTH = 220;

const HIDDEN = { visibility: 'hidden' } as const;

const ARROW_STEPS: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

/** Clear air between the sticker and the chrome, on whichever side it lands. */
const BUY_BUTTON_GAP = 8;

/**
 * How far the corner handles stick out past the sticker's own box: `size-3` at
 * `-1.5`, so 6px on every side. Part of what the chrome has to clear — a
 * clearance measured to the artwork's edge puts the toolbar on the handles.
 */
const HANDLE_OUTSET = 6;

/**
 * The dots stay small so they do not cover the artwork, but a finger needs about
 * 40px to land on one: an invisible ring around each takes the press. 12px
 * corners become 40px targets, the 16px knob a 44px one. Each ring is pushed
 * outward, away from the sticker, so on a small sticker the rings do not cover
 * the body and it can still be dragged.
 */
const HANDLE_HIT_AREA = "before:absolute before:-inset-3.5 before:content-['']";

/**
 * `compactChrome`: smaller, translucent dots for art only a few dots wide (a Tree
 * Farm ornament), where the full-size ones cover it. `m-0.5` keeps an 8px corner
 * centred where the 12px one was; the wider ring keeps the ~40px target.
 */
const COMPACT_HIT_AREA = "before:absolute before:-inset-4 before:content-['']";
const HANDLE_LOOK = {
  full: { corner: 'size-3 bg-blue-5', knob: 'size-4 bg-blue-5', border: 'border-blue-5' },
  compact: {
    corner: 'size-2 m-0.5 bg-blue-5/40',
    knob: 'size-3 bg-blue-5/40',
    border: 'border-blue-5/50',
  },
} as const;

/**
 * Every ancestor that clips, nearest first. The nearest is the carousel's
 * viewport on the image detail page, whose bottom edge is the bottom of the
 * media box; the beside chrome intersects them all.
 *
 * Returns the elements rather than their boxes: which ancestor clips is a property of
 * the tree and changes only when the tree does, but where it *is* changes on
 * every scroll. Caching the node and reading its rect per measure keeps the rect
 * live while keeping this walk — a `getComputedStyle` per ancestor, each forcing
 * a style recalc — off the pointermove path.
 */
function clipElements(element: HTMLElement): HTMLElement[] {
  const found: HTMLElement[] = [];
  for (let node = element.parentElement; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.overflowX !== 'visible' || style.overflowY !== 'visible') found.push(node);
  }
  return found;
}

const CORNERS = [
  {
    sx: -1,
    sy: -1,
    className:
      '-left-1.5 -top-1.5 cursor-nwse-resize before:-translate-x-2.5 before:-translate-y-2.5',
  },
  {
    sx: 1,
    sy: -1,
    className:
      '-right-1.5 -top-1.5 cursor-nesw-resize before:translate-x-2.5 before:-translate-y-2.5',
  },
  {
    sx: -1,
    sy: 1,
    className:
      '-bottom-1.5 -left-1.5 cursor-nesw-resize before:-translate-x-2.5 before:translate-y-2.5',
  },
  {
    sx: 1,
    sy: 1,
    className:
      '-bottom-1.5 -right-1.5 cursor-nwse-resize before:translate-x-2.5 before:translate-y-2.5',
  },
];

/**
 * One sticker being positioned, drawn in the image's own media box.
 *
 * Every draft carries its own controls, so any of them can be adjusted or bought
 * without being selected first — placing is one click, not two.
 *
 * ⚠️ The buy buttons do not avoid each other. Each one knows about the tray and
 * the clipping viewport and nothing else, so two stickers close together get
 * overlapping buttons. Teaching them to avoid each other is the obvious fix and
 * the wrong one: A flips to clear B, which moves B's obstacle, which flips B,
 * and the pair never settles. Selection raises z-order so the one last touched
 * is on top and reachable; beyond that, moving the stickers apart is the fix.
 */
/**
 * A sticker in Movement drawn at its key opacity, as `filter` because the treatments own
 * `opacity`. Never fainter than a ghost, so a sticker on a hidden key can still be picked up.
 */
const keyFade = (shown: number | undefined) =>
  shown == null || shown >= 1
    ? undefined
    : { filter: `opacity(${Math.max(shown, KEY_GHOST_OPACITY)})` };
const KEY_GHOST_OPACITY = 0.2;

export function DraftSticker({
  draft,
  art,
  selected,
  dressed,
  price,
  creatorMaxScale,
  freeOffer,
  ownerShare,
  ownerUsername,
  onGesture,
  onDuplicate,
  purchase,
  commit,
  artwork,
  opaque,
  liftOverTray,
  knobFlips,
  compactChrome = false,
  chromeBeside = false,
}: {
  draft: StickerDraft;
  /** The sticker's artwork; or pass `artwork` to draw something else in its place. */
  art?: ResolvedSticker;
  /** Only decides what is on top. Every draft carries its own controls. */
  selected: boolean;
  dressed: StickerTreatment;
  price: number;
  creatorMaxScale: number;
  /**
   * The free option, when this creator has a slot open and the placer still has
   * their day. `null` means paid is the only offer — including while the
   * standing query is still in flight.
   */
  freeOffer: { instant: boolean } | null;
  ownerShare: number | undefined;
  ownerUsername: string | null | undefined;
  onGesture: StartGesture;
  /**
   * Makes a second draft of this sticker. Supplied by the host rather than
   * called on the store from here, because whether the copy needs to be bought
   * depends on the viewer's remaining uses — which the layer can see and this
   * component cannot.
   */
  onDuplicate?: (id: string) => string | null;
  /**
   * What this draft still has to buy, decided ACROSS the drafts on the image
   * rather than frozen onto this one when it was created.
   *
   * The draft's own `purchase` is the sticker-not-owned-yet case, which is a
   * fact about this draft. Whether an owned sticker's use is available is a fact
   * about the whole set — delete a draft and its use goes to the next one — so
   * the host recomputes it and passes it down.
   */
  purchase?: DraftPurchase;
  /**
   * Replaces the note, payout and buy cluster under the toolbar, for a host that
   * saves the draft through its own mutation (a Hat Turf hat). With it set, the
   * pricing props are unused and nothing here can charge.
   */
  commit?: ReactNode;
  /** Drawn instead of `art`, filling the draft's width (a Hat Turf hat's fitted art). */
  artwork?: ReactNode;
  /** No opacity control: the draft stays fully opaque (a Hat Turf hat). */
  opaque?: boolean;
  /** Pull the cluster over the draft when the tray covers it, not only past the clip (a Hat Turf hat). */
  liftOverTray?: boolean;
  /** Hang the rotate knob below when above would put it past the clipping edge (a Hat Turf hat). */
  knobFlips?: boolean;
  /** Smaller, translucent resize and rotate dots, for small art (a Tree Farm ornament). */
  compactChrome?: boolean;
  /**
   * The controls sit beside the sticker, portalled out of the clipping card, rather than
   * under it (a Tree Farm ornament: under it they covered the tree and the card cut them off).
   */
  chromeBeside?: boolean;
}) {
  const useStore = useDraftStoreHook();
  const markPurchased = useStore((state) => state.markPurchased);
  const markPaidForUse = useStore((state) => state.markPaidForUse);
  const previewing = useStore((state) => state.previewing);
  const look = compactChrome ? HANDLE_LOOK.compact : HANDLE_LOOK.full;
  const hitArea = compactChrome ? COMPACT_HIT_AREA : HANDLE_HIT_AREA;
  const { purchaseShopItem, purchasingShopItem } = useMutateCosmeticShop();
  const queryUtils = trpc.useUtils();
  // 🔴 ONE KEY PER STICKER PER SESSION, HELD IN THE STORE — not one per draft.
  // A pack grants the sticker itself and `markPurchased` then frees every draft
  // of it, so two copies showing two buy buttons are ONE buying intent. Minted
  // per draft, pressing both within a second was two keys and two charges for
  // something you only get once; duplicating put those two buttons a click
  // apart. The per-use path below is unaffected: each use genuinely is another
  // purchase.
  const packPurchaseKey = useStore((state) => state.packPurchaseKey);
  const clearPackPurchaseKey = useStore((state) => state.clearPackPurchaseKey);
  const buyUses = useBuyStickerUses();

  const buySticker = async () => {
    const pack = purchase?.pack;
    if (!pack) return;

    try {
      await purchaseShopItem({
        shopItemId: pack.shopItemId,
        viaShopUserId: pack.viaShopUserId,
        payWith: pack.acceptsBlue ? 'blue-first' : undefined,
        // One key per sticker per session: a double-click, a retry, a second tab
        // — or the second copy's own buy button — are one intent, charged once.
        idempotencyKey: packPurchaseKey(draft.cosmeticId),
        // The number this button is showing. A listing re-priced while the panel
        // sat open must refuse rather than charge something else.
        expectedUnitAmount: pack.unitAmount,
      });
      // A pack grants the sticker itself, so every draft of it becomes
      // placeable — but the balance behind them has to be refetched, or the
      // tray keeps calling this sticker spent and offering to sell it again.
      await queryUtils.cosmetic.getStickerBalances.invalidate();
      markPurchased(draft.cosmeticId);
      // 🔴 SUCCESS ENDS THE INTENT; THE SESSION DOES NOT. The server's
      // idempotency check is not a soft dedupe — it looks up a persisted
      // purchase row and throws — so holding this key would refuse the NEXT
      // legitimate purchase of the same pack in this session with "this purchase
      // has already been completed", and the sticker would stay unbuyable until
      // a reload. Buy a refill pack, spend it, want another: that flow worked
      // before the key became session-scoped and has to keep working.
      //
      // The race this key exists for is unaffected: two copies pressed inside
      // the same second both read the key BEFORE either resolves, so the second
      // is still refused as one intent charged once.
      clearPackPurchaseKey(draft.cosmeticId);
      showSuccessNotification({
        title: 'Sticker purchased',
        message: 'Place it whenever you like — it stays where you put it.',
      });
    } catch (error) {
      // 🔴 ONLY WHERE THE SERVER DECLINED. A 4xx other than 408 and 429 is the end
      // of the attempt, so the next press is a new intent and needs a new key. A
      // 5xx or a timeout is NOT: the charge may well have gone through. Nor is a
      // 429: an earlier press under this key may still be charging. Minting a
      // fresh key for the retry is how one purchase becomes two. Holding it wrongly costs
      // a refusal on the next press; releasing it wrongly costs someone's Buzz.
      if (purchaseCanBeRetriedFresh(error)) clearPackPurchaseKey(draft.cosmeticId);
      showErrorNotification({
        title: 'Could not buy that sticker',
        error: error instanceof Error ? error : new Error('Purchase failed'),
      });
    }
  };

  // Only the one use this draft will spend. Buying a stack you may not place is
  // the shop's business, not this button's — the sticker is already arranged and
  // the next press after this one is Place.
  const buyOneUse = async () => {
    const perUse = purchase?.perUse;
    if (perUse == null) return;

    try {
      await buyUses.mutateAsync({
        cosmeticId: draft.cosmeticId,
        quantity: 1,
        // What the button charged for. The server refuses if the creator has
        // moved the price since this rendered.
        expectedPricePerUse: perUse,
        payWith: 'default',
      });
      // 🔴 THE USE BELONGS TO THE DRAFT THAT PAID FOR IT. Coverage is otherwise
      // assigned in creation order, so buying from the second of two copies
      // raised the balance and covered the FIRST — this button would not change,
      // which reads as a purchase that failed and invites paying twice.
      markPaidForUse(draft.id);
    } catch (error) {
      showErrorNotification({
        title: 'Could not buy a use',
        error: error instanceof Error ? error : new Error('Purchase failed'),
      });
    }
  };

  const select = useStore((state) => state.select);
  const cancelDraft = useStore((state) => state.cancelDraft);
  const move = useStore((state) => state.move);

  // `null` until somebody presses the control, which is what lets the default
  // track an offer that arrives with a query rather than freezing whatever was
  // known on the first render. See `isPlacingFree`.
  const [payChoice, setPayChoice] = useState<'free' | 'paid' | null>(null);
  const placingFree = isPlacingFree(payChoice, freeOffer);
  const payMode = placingFree ? 'free' : 'paid';

  // Settling on paid after a refused claim, rather than leaving the control on
  // an offer that is gone. Passed down rather than handled here because the
  // mutation is the only thing that knows the claim was refused.
  const place = useCreateStickerPlacement(draft.id, () => setPayChoice('paid'));
  const spendTypes = useAvailableBuzz();

  // While the sticker is unbought the chip names who that payment goes to — the
  // sticker's maker — not who the later placement pays. Two payments, two
  // recipients, and only one of them is being made right now.
  //
  // Nothing at all on a free placement: there are no proceeds to split, so a
  // share of them is a claim about money that does not move. PR 3's accept
  // reward is the creator's side of a free placement and is not derived from
  // this split, so it does not belong in this sentence either.
  const payout = purchase
    ? stickerPurchaseCopy(purchase.creatorUsername)
    : placingFree
    ? null
    : payoutCopy(ownerShare, ownerUsername);

  // Which of the two refill prices is being offered. Defaults to the single
  // use: it is the cheaper of the two and exactly what placing this draft
  // spends, so the larger commitment is the one you have to ask for.
  const [buyMode, setBuyMode] = useState<'use' | 'pack'>('use');
  const canBuyUse = purchase?.perUse != null;
  const canBuyPack = !!purchase?.pack;
  const offersBoth = canBuyUse && canBuyPack;
  // A first purchase has no per-use option at all — you cannot top up a sticker
  // you do not own — so the toggle's value only decides anything when both are
  // open.
  const effectiveMode = offersBoth ? buyMode : canBuyPack ? 'pack' : 'use';
  const packUses = purchase?.pack?.uses;

  // Local to the draft rather than in the store: it is written once, read once
  // at purchase, and putting it in the store would make every keystroke a
  // store write that re-renders the layer mid-arrangement.
  const [note, setNote] = useState('');
  const [writingNote, setWritingNote] = useState(false);

  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLDivElement>(null);

  // Both the tray and the carousel's clipped viewport can swallow the cluster,
  // so it moves above the sticker when that is the better of the two positions.
  // The two standoffs and the lift ride along because they come from the same
  // measurement, and because the side they apply to is decided in the same
  // breath — see the note above `setPosition` in `measure`.
  const [{ flipped, below, above, lift, knobBelow }, setPosition] = useState({
    flipped: false,
    lift: 0,
    below: 0,
    above: 0,
    knobBelow: false,
  });
  const trayElement = useStore((state) => state.tray);
  // Starts hidden: until the first measure there is no position, and a fixed box at 0,0 flashes.
  const [beside, setBeside] = useState({
    left: 0,
    top: 0,
    side: 'right' as 'left' | 'right',
    hidden: true,
  });

  // `measure` is what the ResizeObserver, the window listener and the beside chrome's frame loop are bound to,
  // so it has to keep its identity across a drag — otherwise re-binding them is
  // back on the pointermove path, which is the whole problem. It reads the
  // values it needs through a ref instead of closing over them.
  const frame = useRef({
    flipped,
    lift,
    liftOverTray,
    knobFlips,
    knobBelow,
    rotation: draft.rotation,
  });
  frame.current = { flipped, lift, liftOverTray, knobFlips, knobBelow, rotation: draft.rotation };

  const clip = useRef<HTMLElement | null>(null);
  // Every clipping ancestor, for the beside chrome: the app's scroll area sits under the fixed
  // header, so the nearest one (the card) alone lets the bar ride up over the header.
  const clips = useRef<HTMLElement[]>([]);

  const measure = useCallback(() => {
    const element = rootRef.current;
    const button = buttonRef.current;
    if (!element || !button) return;

    const { flipped, lift, liftOverTray, knobFlips, rotation } = frame.current;
    const { tray, interaction } = useStore.getState();
    const clipBox = clip.current?.getBoundingClientRect() ?? null;
    if (chromeBeside) {
      setBeside((current) => {
        const next = besideChromePosition({
          sticker: element.getBoundingClientRect(),
          cluster: { width: button.offsetWidth, height: button.offsetHeight },
          viewport: { width: window.innerWidth, height: window.innerHeight },
          visible: intersectBoxes(
            { top: 0, bottom: window.innerHeight, left: 0, right: window.innerWidth },
            clips.current.map((node) => node.getBoundingClientRect())
          ),
          tray: tray?.getBoundingClientRect() ?? null,
          rotation,
          knobOffset: KNOB_OFFSET,
          outset: HANDLE_OUTSET,
          gap: BUY_BUTTON_GAP,
          side: current.side,
        });
        return current.left === next.left &&
          current.top === next.top &&
          current.side === next.side &&
          current.hidden === next.hidden
          ? current
          : next;
      });
      return;
    }
    // Decided here, with the standoffs that depend on it, and held still through a rotate drag:
    // the drag reads the side it started on, so a swap mid-turn would spin the sticker half a turn.
    let knobBelow = false;
    if (knobFlips) {
      const rect = element.getBoundingClientRect();
      knobBelow =
        interaction === 'rotate'
          ? frame.current.knobBelow
          : knobBelowFor({
              centre: { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
              height: rect.height,
              rotation,
              knobOffset: KNOB_OFFSET,
              clip: clipBox ?? {
                top: 0,
                left: 0,
                right: window.innerWidth,
                bottom: window.innerHeight,
              },
              current: frame.current.knobBelow,
            });
    }
    // 🔴 THE SIDE AND THE TWO STANDOFFS MOVE IN ONE UPDATE. Writing the margin
    // to the node while the class comes from state splits them across a render:
    // the element then carries the standoff for the side it just left, and the
    // real distance between the two candidate positions is off by `below +
    // above` against the model `candidateDistance` builds. A flip decision feeds
    // on that mismatch.
    const next = placeButtonPosition({
      sticker: element,
      cluster: button,
      tray: tray?.getBoundingClientRect() ?? null,
      clip: clipBox,
      flipped,
      lift,
      liftOverTray,
      rotation,
      knobOffset: KNOB_OFFSET,
      knobBelow,
      outset: HANDLE_OUTSET,
      gap: BUY_BUTTON_GAP,
    });
    if (!next) return;

    // Every pointer move re-measures, so bail on an unchanged result rather
    // than handing React a new object to re-render for.
    setPosition((current) =>
      current.flipped === next.flipped &&
      current.below === next.below &&
      current.above === next.above &&
      current.lift === next.lift &&
      current.knobBelow === knobBelow
        ? current
        : { ...next, knobBelow }
    );
  }, [useStore, chromeBeside]);

  const remeasure = useCallback(() => {
    const found = rootRef.current ? clipElements(rootRef.current) : [];
    clip.current = found[0] ?? null;
    clips.current = found;
    measure();
  }, [measure]);

  // The tray grows when its price line wraps, when the balances land, and when
  // the top-up panel opens — each of those moves the band under an existing
  // draft, with no pointer event to notice it by.
  //
  // The sticker is watched for a different reason: its image has no intrinsic
  // size until it loads, so the first measure on a cold start runs against a
  // near-zero height. Swapping to a taller sticker is the same problem, and the
  // deps cannot see it.
  //
  // The button is watched for the third reason: `buttonHeight` feeds the
  // distance between the two positions, and the payout caption under it arrives
  // with a query rather than with the first paint. The decision would otherwise
  // be made against a one-line button and never revisited until the next drag.
  // Safe to observe: a flip moves the button, it does not resize it, so this
  // cannot feed itself.
  //
  // None of this is a function of where the sticker currently is, so it is bound
  // once rather than on the pointermove path.
  useLayoutEffect(() => {
    const element = rootRef.current;
    if (!element) return;

    // `measure`, not `remeasure`: a resize gesture rewrites `scale` every frame,
    // which resizes the root, which fires this — so refreshing the clip here put
    // the ancestor walk back on the pointermove path for one of the three
    // gestures, which is exactly what the comment above claims it does not do. A
    // size change cannot move the clipping ancestor, so there is nothing to
    // re-derive; mount, a tray change and a window resize still do.
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (buttonRef.current) observer.observe(buttonRef.current);
    if (trayElement) observer.observe(trayElement);
    window.addEventListener('resize', remeasure);
    remeasure();
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', remeasure);
    };
    // No `selected` here: it decides z-order and nothing this measures. The
    // component only exists while its draft does, so the element is committed
    // before this first runs. `measure` and `remeasure` change only with
    // `chromeBeside`, so this binds once per mode.
  }, [measure, remeasure, trayElement]);

  // A fixed cluster does not move with its card: not on a scroll, and not on a reflow that moves
  // the card (a tree ahead of it ships), which fires nothing. So the sticker's place on screen
  // is polled. One rect read a frame; `measure` runs only when it moved.
  useEffect(() => {
    if (!chromeBeside) return;
    let frame = 0;
    let last = '';
    const tick = () => {
      const rect = rootRef.current?.getBoundingClientRect();
      const at = rect ? `${rect.left},${rect.top}` : '';
      if (at !== last) {
        last = at;
        measure();
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [chromeBeside, measure]);

  // The cheap half, and the only one a gesture reaches: rect and offset reads,
  // no style recalc. Which ancestor clips is a property of the tree, not of the
  // sticker's own transform, so none of these deps can change it.
  // Ending a turn re-decides the knob's side, which the turn held still.
  const rotating = useStore((state) => state.interaction === 'rotate');
  useLayoutEffect(() => {
    measure();
  }, [measure, draft.x, draft.y, draft.scale, draft.rotation, flipped, rotating]);

  const begin =
    (mode: Gesture['mode'], corner?: { sx: number; sy: number }) => (event: React.PointerEvent) => {
      event.preventDefault();
      event.stopPropagation();

      const point = pointerToSurfaceFraction(event.clientX, event.clientY, useStore);
      const element = rootRef.current;
      if (!point || !element) return;

      // Selection follows the gesture rather than the press. Pressing an
      // unselected sticker both selects it and starts the drag — one gesture,
      // not two — but a press that is REFUSED because another pointer already
      // holds a drag must not move the selection either, or the highlight and
      // the z-order land on a sticker nobody is dragging.
      //
      // Capturing the pointer is what lets the layer trust the id alone: the up
      // or cancel is then delivered to this element wherever the pointer goes,
      // including outside the window, so a drag cannot be stranded by an event
      // that never arrives. Touch pointers are captured implicitly already; this
      // is what brings mouse and pen up to the same guarantee. It can throw if
      // the pointer is no longer active by the time we get here, which is not a
      // reason to abandon a gesture that is otherwise fine.
      const target = event.currentTarget;
      const take = (gesture: Gesture) => {
        if (!onGesture(gesture)) return;
        select(gesture.draftId);
        try {
          target.setPointerCapture(gesture.pointerId);
        } catch {
          // Pointer already gone; the layer's own up/cancel handling still ends it.
        }
      };

      if (mode === 'move') {
        /**
         * Alt-drag leaves a copy behind and drags the new one, the way every
         * photo editor does it.
         *
         * The gesture continues against the COPY rather than the original, which
         * is why `onDuplicate` hands back an id: dragging the original instead
         * would leave the duplicate stranded under the pointer and move the
         * thing the placer was trying to keep in place.
         *
         * The copy lands at the original's position for this path — the button's
         * nudge exists so a click produces something visible, but an alt-drag is
         * about to be positioned by the pointer, and offsetting it first makes
         * the sticker jump out from under the cursor at the start of the drag.
         */
        const altCopyId = event.altKey ? onDuplicate?.(draft.id) : null;
        if (altCopyId) move(altCopyId, { x: draft.x, y: draft.y });

        // Keep the sticker where it was relative to the grab, instead of
        // snapping its anchor to the cursor.
        take({
          draftId: altCopyId ?? draft.id,
          pointerId: event.pointerId,
          mode: 'move',
          offsetX: draft.x - point.x,
          offsetY: draft.y - point.y,
        });
      } else if (mode === 'resize' && corner) {
        const { bounds } = point;
        const width = draft.scale * bounds.width;
        // `rootRef` is the unrotated frame, so this is the sticker's own aspect
        // ratio rather than the ratio of the box its rotated form occupies.
        const aspect = element.offsetWidth / element.offsetHeight;
        // draft.x/y is the artwork's anchor, so the corner is measured from there, not the centre.
        const pin = stickerPin(art?.anchor, draft.flip);
        const anchor = rotate(
          (-corner.sx / 2 - pin.x) * width,
          ((-corner.sy / 2 - pin.y) * width) / aspect,
          draft.rotation
        );

        take({
          draftId: draft.id,
          pointerId: event.pointerId,
          mode: 'resize',
          anchorX: draft.x * bounds.width + anchor.x,
          anchorY: draft.y * bounds.height + anchor.y,
          sx: corner.sx,
          sy: corner.sy,
          aspect,
          pin,
        });
      } else {
        take({
          draftId: draft.id,
          pointerId: event.pointerId,
          mode: 'rotate',
          knobBelow,
          grab: knobGrab(stickerPin(art?.anchor, draft.flip), element, knobBelow),
        });
      }
    };

  // Selects as well as stopping the drag, so the lower of two stacked drafts
  // does not have controls buried under its neighbour — `selected` is the only
  // input to z-order. Gated on there being no live gesture, the same rule
  // `take()` applies: a press that arrives while another finger is dragging must
  // not move the selection, or the sticker being dragged drops behind its
  // neighbour under the finger holding it.
  const pressPanel = (event: React.PointerEvent) => {
    event.stopPropagation();
    if (!useStore.getState().interaction) select(draft.id);
  };

  // One payload for both buttons, so the two offers cannot drift into placing
  // different stickers. `free` is the only thing that differs, and it selects a
  // path rather than asserting anything — the server re-decides all of it.
  // Label of this draft's pay button; the editor's floating Place presses that button.
  const primaryLabel = commit
    ? null
    : purchase && effectiveMode === 'pack' && purchase.pack
    ? purchase.refill
      ? 'Buy another pack'
      : 'Purchase sticker'
    : purchase
    ? 'Buy a use'
    : placingFree
    ? 'Place free'
    : `Place · ${numberWithCommas(price)} Buzz`;
  const setPrimaryLabel = useStore((state) => state.setPrimaryLabel);
  useEffect(() => {
    setPrimaryLabel(draft.id, primaryLabel);
    return () => setPrimaryLabel(draft.id, null);
  }, [draft.id, primaryLabel, setPrimaryLabel]);

  // Disabled only; StickerMotionEditor shows the reason.
  const motionRefused =
    !!draft.motion?.on &&
    draft.motion.keys.length > 0 &&
    stickerKeysRefusal(draft.motion.keys, draft.opacity) != null;

  const placementInput = () => {
    const scale = snapScaleOvershoot(draft.scale, creatorMaxScale);
    const track =
      draft.motion?.on && draft.motion.keys.length
        ? (() => {
            const keys = stickerKeysTrack(draft.motion.keys);
            return {
              ...keys,
              keys: keys.keys.map((key) => ({
                ...key,
                s: snapScaleOvershoot(key.s, creatorMaxScale),
              })),
            };
          })()
        : null;
    const first = track?.keys[0];
    return {
      imageId: draft.imageId,
      free: placingFree,
      ...(track ? { track } : {}),
      data: {
        cosmeticId: draft.cosmeticId,
        // A moving sticker's own pose is its first key, so anything that ignores tracks draws
        // it where it starts.
        x: first?.x ?? draft.x,
        y: first?.y ?? draft.y,
        scale: first ? snapScaleOvershoot(first.s, creatorMaxScale) : scale,
        rotation: first?.r ?? draft.rotation,
        flip: draft.flip,
        opacity: draft.opacity,
        // Sent only when there is something to send, so an opened-then-abandoned
        // field is the same as never opening it.
        ...(note.trim() ? { comment: note } : {}),
      },
    };
  };

  // Must mirror when this draft's own Place button would place it.
  const latestInput = useRef(placementInput);
  latestInput.current = placementInput;
  // Not while its own placement is in flight, or Place all would place it a second time.
  const readyToPlace = !commit && !purchase && !motionRefused && !place.isPending;
  const setReadyPlacement = useStore((state) => state.setReadyPlacement);
  const placingAll = useStore((state) => state.placingAll);
  useEffect(() => {
    setReadyPlacement(
      draft.id,
      readyToPlace ? { free: placingFree, input: () => latestInput.current() } : null
    );
    return () => setReadyPlacement(draft.id, null);
  }, [draft.id, readyToPlace, placingFree, setReadyPlacement]);

  /**
   * A second copy of this sticker, already arranged.
   *
   * Placing several of one sticker meant a trip back through the tray for each,
   * which is what this removes. It creates a DRAFT and nothing else — the copy
   * is bought and placed by the same button and the same mutation as the first,
   * so there is no second route into the charge path and nothing here can place
   * a sticker without being charged for it.
   *
   * Absent rather than disabled where the host does not supply a handler: a
   * control that cannot act is a question the placer has to answer by pressing
   * it.
   */
  const duplicateControl = onDuplicate && (
    <Tooltip label="Duplicate" withinPortal>
      <ActionIcon
        size="sm"
        radius="xl"
        variant="subtle"
        color="gray"
        aria-label="Duplicate this sticker"
        onClick={() => onDuplicate(draft.id)}
      >
        <IconCopy size={14} />
      </ActionIcon>
    </Tooltip>
  );

  const flipControl = (
    <Tooltip label={draft.flip ? 'Unflip' : 'Flip'} withinPortal>
      <ActionIcon
        size="sm"
        radius="xl"
        variant="subtle"
        color={draft.flip ? 'blue' : 'gray'}
        aria-label={draft.flip ? 'Unflip this sticker' : 'Flip this sticker'}
        onClick={() => move(draft.id, { flip: !draft.flip })}
      >
        {/* Tabler names these for the MIRROR AXIS, not the motion: this control
            mirrors left-to-right (`scaleX(-1)`, see `placement-appearance`), and
            the glyph that draws a vertical mirror line is `IconFlipVertical`.
            The same crossed pairing is in the drawing editor's flip controls. */}
        <IconFlipVertical size={14} />
      </ActionIcon>
    </Tooltip>
  );

  // The slider is behind a control rather than always on screen: it is set once,
  // and a slider parked on the artwork would be in the way of every later drag.
  const opacityControl = (
    <Popover width={210} position="top" withArrow withinPortal shadow="md">
      <Popover.Target>
        <ActionIcon
          size="sm"
          radius="xl"
          variant="subtle"
          color={draft.opacity < 1 ? 'blue' : 'gray'}
          aria-label="Set this sticker's opacity"
        >
          <IconDropletHalf2 size={14} />
        </ActionIcon>
      </Popover.Target>
      {/* Portalled, so the cluster's hiding does not reach it. A keyboard press
          on the toggle is not an outside click, so the slider stays open. */}
      <Popover.Dropdown p="sm" style={previewing ? HIDDEN : undefined}>
        <Text size="xs" c="dimmed" className="mb-2">
          Opacity
        </Text>
        {/* The floor is the slider's own minimum, so the range you can drag
            through is the range the server accepts — the value can never be one
            the purchase would then refuse. The refusal still lives in the
            schema; this only keeps the two from disagreeing in front of the
            person placing it. */}
        <Slider
          min={Math.round(STICKER_PLACEMENT_MIN_OPACITY * 100)}
          max={100}
          step={5}
          value={Math.round(draft.opacity * 100)}
          onChange={(value) => move(draft.id, { opacity: value / 100 })}
          label={(value) => `${value}%`}
          aria-label="Sticker opacity"
        />
      </Popover.Dropdown>
    </Popover>
  );

  const removeControl = (
    <Tooltip label="Remove" withinPortal>
      <ActionIcon
        size="sm"
        radius="xl"
        variant="subtle"
        color="gray"
        aria-label="Remove this sticker"
        onClick={() => cancelDraft(draft.id)}
      >
        <IconTrash size={14} />
      </ActionIcon>
    </Tooltip>
  );

  const artworkImage =
    artwork ??
    (art && (
      <EdgeImage
        src={art.url}
        alt={`:${art.slug}:`}
        options={{ width: 512, anim: art.animated, optimized: true }}
        style={{
          width: '100%',
          height: 'auto',
          display: 'block',
          pointerEvents: 'none',
          ...dressed.imageStyle?.detail,
          ...stickerArtworkStyle(draft),
        }}
        draggable={false}
      />
    ));

  const outOfCard = (node: ReactNode) => (chromeBeside ? createPortal(node, document.body) : node);

  return (
    /**
     * 🔴 THE ROTATION LIVES ON THE INNER ELEMENT, AND THAT IS THE WHOLE FIX.
     *
     * This outer box is the sticker's unrotated frame: it carries the position,
     * the size and the stacking, and nothing else. Only the artwork and the
     * handles that belong to the artwork's own box are inside the rotated child.
     * The toolbar, the note, the payout caption and the Buzz button are its
     * SIBLING, so no amount of rotation can reach them.
     *
     * They used to be inside it, held level by a counter-rotation. That is not
     * the same thing: the cluster was still ANCHORED to the sticker's rotated
     * bottom edge, so past about a quarter turn the anchor swung over the
     * artwork and the upright cluster painted on top of the thing being edited.
     * Un-rotating something anchored in a rotated frame fixes how it reads and
     * not where it lands.
     *
     * Do not move the chrome back inside, and do not put the rotation back on
     * this element — either one restores the bug.
     */
    <div
      ref={rootRef}
      // A finger on the draft is editing it, not swiping the carousel.
      {...{ [STICKER_EDITOR_ATTR]: '' }}
      className="pointer-events-none absolute"
      style={{
        left: `${draft.x * 100}%`,
        top: `${draft.y * 100}%`,
        width: `${draft.scale * 100}%`,
        transform: stickerAnchorTranslate,
        ...stickerAnchorVars(art?.anchor, draft.flip),
        // Above the owner's pending controls (see placement-layers.ts).
        // Selection still decides between two drafts — close together they have
        // overlapping buy buttons, and the one just touched should be the one
        // the next click reaches.
        zIndex: selected ? DRAFT_STICKER_Z + 1 : DRAFT_STICKER_Z,
      }}
    >
      <div
        className={clsx('relative', !previewing && 'pointer-events-auto cursor-move')}
        style={{
          transform: `rotate(${draft.rotation}deg)`,
          transformOrigin: stickerAnchorOrigin,
          touchAction: 'none',
        }}
        onPointerDown={begin('move')}
        // The keyboard path to the same move: arrows nudge, Shift for a bigger step.
        tabIndex={0}
        data-arrow-keys
        aria-label="Sticker position: arrow keys to move"
        onKeyDown={(event) => {
          const step = event.shiftKey ? 0.05 : 0.01;
          const delta = ARROW_STEPS[event.key];
          if (!delta) return;
          event.preventDefault();
          // The store clamps to the image.
          move(draft.id, { x: draft.x + delta[0] * step, y: draft.y + delta[1] * step });
        }}
      >
        {/* The rotated wrapper's own transform makes it a stacking context, so a
            negative z-index here stays behind the sticker without reaching
            behind the artwork the sticker sits on. */}
        {dressed.behind && (
          <span
            aria-hidden
            className={dressed.behind.className}
            style={{ zIndex: -1, ...dressed.behind.style, opacity: draft.opacity }}
          />
        )}

        {/* Dressed exactly as it will be once bought. A draft drawn bare is a
            preview of something else: the treatment changes the silhouette — a
            die-cut edge and a plate both grow the sticker's apparent bounds — so
            positioning against the undressed version means moving it again after
            paying. */}
        <div style={keyFade(draft.shown)}>
          {dressed.animationClassName ? (
            <div className={dressed.animationClassName}>{artworkImage}</div>
          ) : (
            artworkImage
          )}
        </div>

        {/* Hidden rather than unmounted: the chrome keeps its box, so the buy
            button's measured side is still right when it comes back. */}
        <div style={previewing ? HIDDEN : undefined}>
          <span
            className={`pointer-events-none absolute inset-0 border-2 border-dashed ${look.border}`}
          />

          {CORNERS.map((corner) => (
            <span
              key={corner.className}
              onPointerDown={begin('resize', corner)}
              className={`absolute rounded-full border-2 border-white ${look.corner} ${hitArea} ${corner.className}`}
            />
          ))}

          <span
            onPointerDown={begin('rotate')}
            data-testid="draft-rotate-knob"
            data-knob-below={knobBelow || undefined}
            className={clsx(
              `absolute left-1/2 -translate-x-1/2 cursor-grab rounded-full border-2 border-white ${look.knob} ${hitArea}`,
              knobBelow ? 'before:translate-y-2.5' : 'before:-translate-y-2.5'
            )}
            style={
              knobBelow ? { bottom: `-${KNOB_OFFSET * 100}%` } : { top: `-${KNOB_OFFSET * 100}%` }
            }
          />
        </div>
      </div>

      {outOfCard(
        <div
          ref={buttonRef}
          // `w-max` and the floor together: an absolutely positioned child is
          // shrink-to-fit against its containing block, which under the sticker is
          // the sticker itself — so a small sticker was squeezing the button until its label
          // clipped and its currency badge lost its padding. The button's size
          // must not be a function of the sticker's.
          // `items-center` rather than text alignment: the caption can be wider
          // than the button, and a `w-max` box sized by whichever is longer leaves
          // the other one off-centre.
          className={clsx(
            'pointer-events-auto flex w-max cursor-auto flex-col items-center gap-1 whitespace-nowrap',
            chromeBeside
              ? 'fixed'
              : ['absolute left-1/2 -translate-x-1/2', flipped ? 'bottom-full' : 'top-full']
          )}
          // Portalled, so the carousel's touch guard no longer finds the draft's own marker above it.
          {...(chromeBeside ? { [STICKER_EDITOR_ATTR]: '' } : null)}
          style={{
            ...(previewing || (chromeBeside && beside.hidden) ? HIDDEN : null),
            minWidth: BUY_BUTTON_MIN_WIDTH,
            // The standoff from the sticker's own box out to the rotated artwork,
            // the knob and the handles. Derived — see `chromeClearance` — because
            // no constant is right at both ends of the scale range or at both ends
            // of the rotation range. Set from the same state as the class above,
            // never written to the node separately.
            ...(chromeBeside
              ? {
                  left: beside.left,
                  top: beside.top,
                  zIndex: selected ? BESIDE_CHROME_Z + 1 : BESIDE_CHROME_Z,
                }
              : flipped
              ? { marginBottom: above - lift }
              : { marginTop: below - lift }),
          }}
          // Outside the rotated body but still inside the draft (in React, even
          // when portalled), and the layer starts a move from a press anywhere on
          // it, so without this every press on the toolbar would also start a drag.
          onPointerDown={(event) => event.stopPropagation()}
        >
          {/* Every control, in one bar, underneath — the arrangement Justin asked
            for on 2026-09-02, replacing two pills bracketing the sticker's top
            corners. On a Tree Farm tree the whole cluster sits beside the
            ornament instead (`chromeBeside`): under it, the bar covered the tree
            and the card cut it off.

            Those pills were children of the rotated element, so they turned with
            the sticker and landed on the artwork; they were a fixed band while
            everything else up there scales with the sticker, so on a small draft
            they converged on the rotate knob and each other; and keeping the buy
            button off them needed a second set of derived offsets that went
            stale the first time a control was added. One bar outside the
            rotation has none of those failure modes.

            Sits closest to the sticker in the cluster. */}
          <div
            className="flex items-center gap-0.5 rounded-full bg-dark-7 px-1 py-0.5"
            onPointerDown={pressPanel}
          >
            {duplicateControl}
            {flipControl}
            {!opaque && opacityControl}
            {removeControl}
          </div>

          {commit ?? (
            <>
              {/* Optional, and folded away until asked for: a field on every draft
            would sit over the artwork through the whole arrangement, which is
            the one thing this overlay is trying not to do. */}
              {writingNote ? (
                <Textarea
                  autoFocus
                  size="xs"
                  autosize
                  minRows={2}
                  maxRows={4}
                  w={NOTE_WIDTH}
                  className="whitespace-normal"
                  placeholder="Say something with it (optional)"
                  maxLength={STICKER_COMMENT_MAX_LENGTH}
                  value={note}
                  onChange={(event) => setNote(event.currentTarget.value)}
                />
              ) : (
                <UnstyledButton
                  className="flex items-center gap-1 rounded-full bg-black/80 px-2 py-0.5 text-xs text-white"
                  onClick={() => setWritingNote(true)}
                >
                  <IconMessage size={12} />
                  Add a note
                </UnstyledButton>
              )}

              {/* Above the button in both states: this is who the press underneath it
            pays, so it reads as a label on the button rather than a footnote
            after the decision. Capped and truncated because the cluster is
            `w-max`, and its width feeds the placement: the overlap test that
            flips it above the sticker, or the side test beside it. */}
              {payout && (
                <div className="max-w-[240px] truncate rounded-full bg-black/80 px-2 py-0.5 text-center">
                  <Text
                    size="xs"
                    fw={500}
                    c="yellow.4"
                    className="leading-tight"
                    title={payout.name}
                  >
                    {payout.lead}
                    {payout.name ? ' ' : ''}
                    {payout.name && <span className="font-bold">{payout.name}</span>}
                  </Text>
                </div>
              )}

              {/* Both ways to pay for a spent sticker, where both are open. One use is
            what placing this draft actually costs; the pack is the listing's own
            price, offered only while it is genuinely on sale. */}
              {offersBoth && (
                <SegmentedControl
                  size="xs"
                  radius="xl"
                  value={buyMode}
                  onChange={(value) => setBuyMode(value as 'use' | 'pack')}
                  data={[
                    { label: '1 use', value: 'use' },
                    {
                      label: packUses == null ? 'Pack' : `${numberWithCommas(packUses)} uses`,
                      value: 'pack',
                    },
                  ]}
                />
              )}

              {/* The other two-way choice, and deliberately the same control as the
            one above it: this is the same kind of decision — which of two
            offers you are taking — made a step later, so giving it a different
            shape would make them read as unrelated. They never coexist; the one
            above only appears on a sticker that still has to be bought.

            The free option carries the mode, which the sticker button upstream
            deliberately does not. This is the last moment the placer can change
            their mind, and it is what makes auto-accept and review read as two
            different offers rather than a setting nobody can see. */}
              {!purchase && freeOffer && (
                <SegmentedControl
                  size="xs"
                  radius="xl"
                  value={payMode}
                  onChange={(value) => setPayChoice(value as 'free' | 'paid')}
                  data={[
                    { label: freeOptionLabel(), value: 'free' },
                    { label: `${numberWithCommas(price)} Buzz`, value: 'paid' },
                  ]}
                />
              )}

              {purchase && effectiveMode === 'pack' && purchase.pack ? (
                <BuzzTransactionButton
                  size="sm"
                  style={{ minWidth: BUY_BUTTON_MIN_WIDTH }}
                  buzzAmount={purchase.pack.unitAmount}
                  accountTypes={purchase.pack.acceptsBlue ? ['blue', ...spendTypes] : spendTypes}
                  label={purchase.refill ? 'Buy another pack' : 'Purchase sticker'}
                  data-draft-primary={draft.id}
                  loading={purchasingShopItem}
                  onPerformTransaction={buySticker}
                />
              ) : purchase ? (
                // Owned, and out of uses. One use, because one is what placing this
                // draft spends.
                <BuzzTransactionButton
                  size="sm"
                  style={{ minWidth: BUY_BUTTON_MIN_WIDTH }}
                  buzzAmount={purchase.perUse ?? 0}
                  accountTypes={spendTypes}
                  label="Buy a use"
                  data-draft-primary={draft.id}
                  loading={buyUses.isPending}
                  // A sticker sold before per-use pricing existed has no price to
                  // charge, and the listing price is not a stand-in for one. Says so
                  // rather than offering a button that cannot work.
                  error={
                    purchase.perUse == null
                      ? 'This sticker sells no extra uses, and it is not on sale right now'
                      : undefined
                  }
                  onPerformTransaction={buyOneUse}
                />
              ) : placingFree ? (
                // Not a `BuzzTransactionButton`. That control exists to show a price
                // and check a balance against it, and a free placement has neither —
                // rendering it at zero would put a currency badge on something nobody
                // is paying for, and its account picker would ask which Buzz to spend.
                // The use it does spend is shown by the tray's own count, and refused
                // by the server independently.
                <Button
                  size="sm"
                  radius="xl"
                  color="yellow"
                  style={{ minWidth: BUY_BUTTON_MIN_WIDTH }}
                  loading={place.isPending}
                  disabled={motionRefused || placingAll}
                  onClick={() => place.mutate(placementInput())}
                  data-draft-primary={draft.id}
                >
                  Place free
                </Button>
              ) : (
                <BuzzTransactionButton
                  size="sm"
                  style={{ minWidth: BUY_BUTTON_MIN_WIDTH }}
                  buzzAmount={price}
                  accountTypes={spendTypes}
                  label="Place"
                  data-draft-primary={draft.id}
                  loading={place.isPending}
                  disabled={motionRefused || placingAll}
                  onPerformTransaction={() => place.mutate(placementInput())}
                />
              )}

              {/* Under the button, not above it: it is a consequence of pressing, and
            above the control it read as a description of the option. Same chip
            shape and same triangle as the second-payment warning below, because
            they are the same kind of thing — a cost you meet by pressing.

            Only where it is true. On an auto-accept space the placement is live
            the moment it is made, so there is no decline to warn about. */}
              {placingFree && freeOffer && !freeOffer.instant && (
                <div className="flex items-center gap-1 rounded-full bg-black/80 px-2 py-0.5">
                  <IconAlertTriangleFilled size={12} className="shrink-0 text-yellow-4" />
                  <Text size="xs" c="gray.3" className="leading-tight">
                    {FREE_REVIEW_CAVEAT}
                  </Text>
                </div>
              )}

              {/* The second payment, said before the first one is made. Someone who
            buys a sticker to put it here and then meets another price has been
            surprised with their own money. */}
              {purchase && (
                <div className="flex items-center gap-1 rounded-full bg-black/80 px-2 py-0.5">
                  <IconAlertTriangleFilled size={12} className="shrink-0 text-yellow-4" />
                  <Text size="xs" c="gray.3" className="leading-tight">
                    Then {numberWithCommas(price)} Buzz to place it
                  </Text>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
