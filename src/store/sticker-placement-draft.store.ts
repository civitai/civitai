import { createContext, useContext } from 'react';
import { create } from 'zustand';
import { mintPurchaseKey } from '~/utils/purchase-key';
import type { StickerTrackKey } from '~/shared/utils/sticker-track';
import type { CreateStickerPlacementInput } from '~/server/schema/placement.schema';
import { keyMinShown, poseAt, upsertKey } from '~/shared/utils/sticker-track-edit';
import {
  STICKER_PLACEMENT_DEFAULT_OPACITY,
  STICKER_PLACEMENT_DEFAULT_SCALE,
  STICKER_PLACEMENT_MAX_OPACITY,
  STICKER_PLACEMENT_MAX_ROTATION,
  STICKER_PLACEMENT_MAX_SCALE,
  STICKER_PLACEMENT_MIN_OPACITY,
  STICKER_PLACEMENT_MIN_SCALE,
} from '~/shared/utils/sticker-placement';

export type StickerInteraction = 'move' | 'resize' | 'rotate';

/**
 * What a draft dragged out of the shop still has to be paid for before it can be
 * placed. Absent on a sticker the placer already owns, which is every draft that
 * came out of the tray.
 */
export type DraftPurchase = {
  /**
   * Buying the sticker itself. Set on a draft dragged out of the shop; absent
   * once it is owned, because a sticker cannot be sold to the same person twice.
   */
  pack?: {
    shopItemId: number;
    unitAmount: number;
    acceptsBlue: boolean;
    /** How many uses it comes with; null is unlimited, undefined not known here. */
    uses?: number | null;
    /** Attributes the sale to the storefront it came from, as the shop grids do. */
    viaShopUserId?: number;
  };
  /**
   * Price of one more use, for a sticker that is owned and spent. Absent when
   * the sticker sells no top-ups at all, which is a real state — a sticker sold
   * before per-use pricing existed has no price to charge.
   */
  perUse?: number;
  /**
   * Whether this is a refill of a sticker already owned rather than a first
   * purchase. Decides what the button calls itself, which `pack` alone cannot:
   * a sticker that sells no uses at all is refillable only by the pack, and
   * would otherwise offer to sell itself to someone who owns it.
   */
  refill?: boolean;
  /** Who made the sticker, for the "this goes to" line on the purchase button. */
  creatorUsername?: string | null;
};

export type StickerDraft = {
  /**
   * Client-side identity. Not the cosmetic: the same sticker can be laid down
   * several times, so `cosmeticId` cannot tell two drafts apart, and index would
   * shift under every removal while a gesture holds a reference to one.
   */
  id: string;
  imageId: number;
  cosmeticId: number;
  /** Fractions of the rendered media box, same as a stored placement. */
  x: number;
  y: number;
  scale: number;
  rotation: number;
  flip: boolean;
  opacity: number;
  /** Set while this sticker is still unbought. Cleared by `markPurchased`. */
  purchase?: DraftPurchase;
  /**
   * Movement on a video: the keys, and whether the sticker is in Movement (`on`) or Static.
   * Switching to Static parks the keys rather than dropping them; only what the sticker is in
   * when it is placed is sent.
   */
  motion?: { on: boolean; keys: StickerTrackKey[] };
  /** In Movement: the key opacity at the playhead, which the draft is drawn at. */
  shown?: number;
};

/**
 * The sticker being positioned, before it is paid for.
 *
 * A store rather than component state because the two halves of the interaction
 * live in different parts of the tree: the tray is fixed to the viewport and the
 * sticker is drawn inside the image's media box. Dragging from one to the other
 * is one gesture across both.
 *
 * `surface` is the media box element itself. Every coordinate here is a fraction
 * of that box, so a drag has to measure it live — the box changes with the
 * sidebar, the viewport and the carousel, and a cached rect silently offsets
 * every subsequent drag.
 */
interface StickerPlacementDraftStore {
  /**
   * Every sticker laid down but not yet bought, in the order they were laid.
   * Several at once because arranging a few and then deciding which to keep is
   * the way people actually use this — and because dragging a second one out
   * used to silently delete the first.
   */
  drafts: StickerDraft[];
  /**
   * Which one the handles, the rotate knob, the remove badge and the buy button
   * belong to. Exactly one, and never zero while any draft exists: N sets of
   * handles is unreadable, and N buy buttons would need to avoid each other —
   * a geometry problem that does not exist while only one is on screen.
   */
  selectedDraftId: string | null;
  /**
   * The image this placement session belongs to — NOT whether the tray is
   * showing. The two were one field, and it meant the panel could not be got out
   * of the way: the panel covers the bottom of the viewport, so a sticker aimed
   * near the bottom edge had nowhere to go, and closing the panel took the draft,
   * the layer drawing it and the coordinate surface with it.
   */
  targetImageId: number | null;
  /** Whether the panel is showing. A session outlives it. */
  trayOpen: boolean;
  /**
   * Every piece of placement chrome hidden — handles, the control bar, the buy
   * button and the panel — so the drafts can be judged as they will look placed.
   */
  previewing: boolean;
  surface: HTMLElement | null;
  /**
   * The tray element, for the one thing outside it that has to know where it is:
   * the buy button, which is drawn in the image's overlay and would otherwise be
   * painted over by it.
   */
  tray: HTMLElement | null;
  /**
   * What the pointer is currently doing, in the store rather than in the layer
   * that draws the handles — a drag can *start* in the tray, which is a
   * different subtree, and the sticker has to follow the same gesture that
   * picked it up rather than waiting to be grabbed a second time.
   */
  interaction: StickerInteraction | null;
  /**
   * The pointer that started a tray pickup, so the layer can hand the drag to
   * that same finger. Without it the layer would arm against whichever pointer
   * moved next, which on a touch screen is not necessarily the one holding the
   * sticker.
   */
  interactionPointerId: number | null;
  /** Idempotency keys for pack purchases, one per sticker per session. */
  packKeys: Record<number, string>;
  /**
   * Drafts whose own buy button paid for a use, oldest purchase first.
   *
   * 🔴 WITHOUT THIS THE USE GOES TO THE WRONG STICKER. Coverage is otherwise
   * assigned in creation order, so buying a use from the second of two copies
   * raised the balance and covered the FIRST — the button that was pressed did
   * not change, which reads as a purchase that failed.
   */
  paidDraftIds: string[];
  /** Records that this draft's own purchase bought a use. */
  markPaidForUse: (draftId: string) => void;

  open: (imageId: number) => void;
  /** End the session outright — every draft, the panel and the target. */
  close: () => void;
  /** Put the panel away and leave the drafts on the image. */
  closeTray: () => void;
  /** Discard one draft, defaulting to the selected one. */
  cancelDraft: (id?: string) => void;
  setPreviewing: (previewing: boolean) => void;
  select: (id: string) => void;
  setSurface: (element: HTMLElement | null) => void;
  setTray: (element: HTMLElement | null) => void;
  begin: (
    cosmeticId: number,
    at?: { x: number; y: number },
    maxScale?: number,
    purchase?: DraftPurchase,
    /** Where the size starts, when the space has its own; the sticker default otherwise. */
    defaultScale?: number
  ) => void;
  /**
   * `begin`, unless this sticker is already drafted: then that draft is selected instead. For a
   * sticker that places once (an ornament hangs once a day), where a second draft could only be
   * refused, and stacked on the first it shows two Place buttons with a note in only one.
   */
  beginOnce: StickerPlacementDraftStore['begin'];
  /**
   * The sticker has been paid for.
   *
   * Without a draft id this clears the gate from EVERY draft of that sticker,
   * which is right for a pack: it grants the sticker itself, and a second copy
   * still asking to be bought would be selling it twice.
   *
   * With one, only that draft is freed. That is the single-use purchase: it buys
   * exactly one placement, and freeing its siblings would put a Place button on
   * stickers the server refuses at `assertHasUse` — a button that says paid on
   * something that was not.
   */
  markPurchased: (cosmeticId: number, draftId?: string) => void;
  setInteraction: (interaction: StickerInteraction | null, pointerId?: number) => void;
  /**
   * The idempotency key for buying one particular sticker in this session.
   *
   * 🔴 PER COSMETIC, NOT PER DRAFT, AND THAT IS THE WHOLE POINT. A pack grants
   * the STICKER — `markPurchased` then frees every draft of it — so two copies
   * of one sticker showing two buy buttons are one buying intent wearing two
   * faces. Minted per draft, pressing both inside the same second is two keys
   * and two charges for the thing you only get once. Duplicating made that a
   * click apart rather than two shop drags apart, which is why it is fixed here.
   *
   * Cleared with the session, so a later session can legitimately buy again.
   */
  packPurchaseKey: (cosmeticId: number) => string;
  /**
   * Forget the key for one sticker, so the next attempt is a NEW intent.
   *
   * Called when a purchase fails outright. An idempotency key exists to make a
   * retry of the SAME attempt safe; reusing it after a definitive failure is a
   * different thing — if the server has recorded that key, the placer is locked
   * out of buying this sticker for the rest of the session with no way back
   * except reloading the page.
   */
  clearPackPurchaseKey: (cosmeticId: number) => void;
  /**
   * A second copy of a draft, ready to be placed on its own.
   *
   * Deliberately NOT a second route into the charge path: it makes another
   * unplaced draft and nothing else, so the copy is bought and committed by the
   * same button, the same mutation and the same guards as the first one. There
   * is no way for a copy to be placed without being charged, because copying
   * places nothing.
   *
   * `purchase` is passed in rather than cloned. The gate on the original says
   * "this sticker has not been bought yet", which is a fact about the viewer's
   * inventory at the moment the copy is made — not a property of the draft — and
   * the caller is what can see the balance.
   */
  duplicateDraft: (id: string, purchase?: DraftPurchase) => string | null;
  /**
   * Moves one draft by id rather than "the current one". A gesture outlives the
   * selection — a press selects and then drags — so resolving the target at
   * every pointer move would let a selection change mid-drag redirect it.
   */
  move: (id: string, next: Partial<Omit<StickerDraft, 'id' | 'imageId' | 'cosmeticId'>>) => void;
  /**
   * Where the video is, in ms. Moving, sizing or turning a sticker in Movement sets a key here,
   * and every sticker in Movement is drawn at its pose for this time.
   */
  playheadMs: number;
  /** Moves the playhead and draws every sticker in Movement there. Sets no key. */
  setPlayhead: (ms: number) => void;
  /** Whether the video is playing, kept in step by the sticker timeline while it is open. */
  videoPlaying: boolean;
  setVideoPlaying: (playing: boolean) => void;
  /** Static or Movement. Movement with no keys starts one at the playhead, at the current pose. */
  setMotion: (id: string, on: boolean) => void;
  /** Replaces a draft's keys (the timeline's edits) and redraws it at the playhead. */
  setKeys: (id: string, keys: StickerTrackKey[]) => void;
  /** Each draft's own pay button, by its label, for the floating Place that presses it. */
  primaryLabels: Record<string, string>;
  setPrimaryLabel: (id: string, label: string | null) => void;
  /** Drafts whose own button would place them now (no purchase first), with what it would send. */
  readyPlacements: Record<string, ReadyPlacement>;
  setReadyPlacement: (id: string, ready: ReadyPlacement | null) => void;
  /** Place all is running; each draft's own Place waits so nothing is placed twice. */
  placingAll: boolean;
  setPlacingAll: (placingAll: boolean) => void;
}

export type ReadyPlacement = {
  free: boolean;
  input: () => CreateStickerPlacementInput;
};

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

/**
 * How far a duplicate lands from the sticker it was copied from, as a fraction
 * of the image.
 *
 * Big enough to see at the smallest sticker size, small enough that the copy
 * reads as belonging to the original rather than as a new pickup dropped
 * somewhere else.
 */
const DUPLICATE_OFFSET = 0.04;

/**
 * One axis of a duplicate's position: away from the original, and never off the
 * image. Moves back toward the middle when a forward nudge would not fit.
 */
const nudge = (value: number) =>
  clamp(value + DUPLICATE_OFFSET <= 1 ? value + DUPLICATE_OFFSET : value - DUPLICATE_OFFSET, 0, 1);

let draftSequence = 0;

/**
 * A draft's id, which never leaves the browser.
 *
 * Feature-detected rather than called directly: `crypto.randomUUID` is undefined
 * outside a secure context, so any http origin that is not localhost — a LAN dev
 * host, an http preview — would throw inside a zustand `set` called from a
 * pointermove handler, taking the whole placement flow down instead of
 * degrading. Same guard the rest of the repo uses on the client.
 *
 * The counter is a sound fallback precisely because these ids are local and
 * short-lived: they identify a draft within one page's session and are never
 * stored, sent, or compared against anything from elsewhere.
 */
const nextDraftId = () =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `draft-${++draftSequence}`;

const ENDED = {
  targetImageId: null,
  trayOpen: false,
  previewing: false,
  drafts: [] as StickerDraft[],
  selectedDraftId: null,
  interaction: null,
  interactionPointerId: null,
  // Minted per session: a key reused across sessions would have the server
  // refuse a purchase someone genuinely wants to make again.
  packKeys: {} as Record<number, string>,
  // Cleared with the session for the same reason the keys are: it describes
  // purchases made against THESE drafts.
  paidDraftIds: [] as string[],
  playheadMs: 0,
  videoPlaying: false,
};

const createDraftStore = () =>
  create<StickerPlacementDraftStore>((set, get) => ({
    drafts: [],
    packKeys: {},
    paidDraftIds: [],
    selectedDraftId: null,
    targetImageId: null,
    trayOpen: false,
    previewing: false,
    surface: null,
    tray: null,
    interaction: null,
    interactionPointerId: null,
    playheadMs: 0,
    videoPlaying: false,
    primaryLabels: {},
    readyPlacements: {},
    placingAll: false,

    // Reopening on the image you are already placing on keeps the drafts — that is
    // the way back to the panel after putting it away, so taking them would punish
    // using it.
    //
    // A different image is a different session, and starting one DISCARDS whatever
    // was arranged on the previous image. That is the intended behaviour, decided
    // by Justin rather than fallen into: moving on to the next image means giving
    // up the stickers you were applying to the last one. Note it is the *new
    // session* that discards them, not the navigation — the drafts survive
    // off-screen, so returning to the image before starting somewhere else brings
    // them and the panel back. Do not add a confirmation here without asking;
    // this looked like a silent-data-loss bug in review and is not one.
    //
    // Neither branch writes `interaction`. It mirrors whether the layer holds a
    // live gesture and only the layer may write it — the different-image branch
    // goes through ENDED, which nulls `targetImageId` and so unmounts the layer,
    // whose cleanup clears it. The same-image branch leaves the layer mounted, so
    // clearing here said "nothing is being dragged" while a finger still was:
    // press `+` with a second finger mid-drag and the tray would then allow a
    // pickup the layer refused to arm, leaving a sticker on the image that
    // followed nothing.
    open: (imageId) =>
      set((state) =>
        state.targetImageId === imageId
          ? { targetImageId: imageId, trayOpen: true, previewing: false }
          : { ...ENDED, targetImageId: imageId, trayOpen: true }
      ),

    close: () => set(ENDED),

    // A session with neither a panel nor a draft has nothing left to show, and
    // leaving `targetImageId` set would keep this image in placement mode — still
    // revealing pending placements, still holding the surface — with nothing on
    // screen to say so or to end it.
    closeTray: () => set((state) => (state.drafts.length ? { trayOpen: false } : ENDED)),

    cancelDraft: (id) =>
      set((state) => {
        const target = id ?? state.selectedDraftId;
        const drafts = state.drafts.filter((draft) => draft.id !== target);
        if (drafts.length === state.drafts.length) return state;
        if (!drafts.length && !state.trayOpen) return ENDED;
        if (!drafts.length) return { drafts, selectedDraftId: null, previewing: false };

        return {
          drafts,
          // Selection follows the removal rather than emptying: the controls have
          // to land on something while any draft is left, or the remaining ones
          // are unreachable and there is no way to remove the next.
          selectedDraftId:
            state.selectedDraftId === target
              ? drafts[drafts.length - 1]?.id ?? null
              : state.selectedDraftId,
          // `interaction` is deliberately NOT cleared here. It mirrors whether the
          // layer holds a live gesture, and only the layer may write it — the tray
          // reads it to decide whether a pickup is allowed. Clearing it from here
          // said "no drag in progress" while a finger was still dragging something
          // else, which let a pickup through that the layer then refused to arm:
          // the new sticker landed on the image and never followed the pointer.
          // Removing a draft mid-drag is harmless without this — `move` already
          // ignores an id that is gone, and the gesture ends on its own pointerup.
        };
      }),

    select: (id) => set({ selectedDraftId: id }),

    setPreviewing: (previewing) =>
      set((state) => ({ previewing: previewing && state.drafts.length > 0 })),

    setInteraction: (interaction, pointerId) =>
      set({ interaction, interactionPointerId: interaction ? pointerId ?? null : null }),
    setSurface: (element) => set({ surface: element }),
    setTray: (element) => set({ tray: element }),

    markPurchased: (cosmeticId, draftId) =>
      set((state) => ({
        drafts: state.drafts.map((draft) =>
          draft.cosmeticId === cosmeticId && draft.purchase && (!draftId || draft.id === draftId)
            ? { ...draft, purchase: undefined }
            : draft
        ),
      })),

    begin: (cosmeticId, at, maxScale, purchase, defaultScale) =>
      set((state) => {
        if (state.targetImageId == null) return state;

        const draft: StickerDraft = {
          ...(purchase ? { purchase } : {}),
          id: nextDraftId(),
          imageId: state.targetImageId,
          cosmeticId,
          x: at?.x ?? 0.5,
          y: at?.y ?? 0.5,
          // Clamp to the space's own ceiling: a start above it makes the first gesture be refused.
          scale: Math.min(
            defaultScale ?? STICKER_PLACEMENT_DEFAULT_SCALE,
            maxScale ?? STICKER_PLACEMENT_MAX_SCALE
          ),
          rotation: 0,
          flip: false,
          opacity: STICKER_PLACEMENT_DEFAULT_OPACITY,
        };

        // Appended and selected: the one just dragged out is the one being placed,
        // and the drag that created it is already in flight against it.
        return { drafts: [...state.drafts, draft], selectedDraftId: draft.id };
      }),

    beginOnce: (cosmeticId, ...rest) => {
      const drafted = get().drafts.find((draft) => draft.cosmeticId === cosmeticId);
      if (drafted) get().select(drafted.id);
      else get().begin(cosmeticId, ...rest);
    },

    packPurchaseKey: (cosmeticId) => {
      const existing = get().packKeys[cosmeticId];
      if (existing) return existing;

      const key = mintPurchaseKey();
      set((state) => ({ packKeys: { ...state.packKeys, [cosmeticId]: key } }));
      return key;
    },

    markPaidForUse: (draftId) =>
      set((state) =>
        state.paidDraftIds.includes(draftId)
          ? state
          : { paidDraftIds: [...state.paidDraftIds, draftId] }
      ),

    clearPackPurchaseKey: (cosmeticId) =>
      set((state) => {
        const { [cosmeticId]: _gone, ...rest } = state.packKeys;
        return { packKeys: rest };
      }),

    duplicateDraft: (id, purchase) => {
      const source = get().drafts.find((draft) => draft.id === id);
      if (!source) return null;

      // The id is minted here rather than inside the updater so it can be handed
      // back: an alt-drag has to continue against the COPY, and the caller cannot
      // ask "which one is new" from outside without racing its own update.
      const copyId = nextDraftId();

      set((state) => {
        const copy: StickerDraft = {
          ...source,
          // One mechanism, not two: the caller's answer wins outright, including
          // when the answer is "nothing to buy". `markPurchased` already writes an
          // undefined `purchase` elsewhere in this store, so an own key holding
          // undefined is the shape the rest of the code already reads.
          purchase,
          id: copyId,
          // Offset so the copy is visibly its own sticker rather than an exact
          // overlap the placer has to discover by dragging the top one off.
          //
          // 🔴 AWAY FROM THE EDGE, NOT CLAMPED TO IT. Clamping ate the whole nudge
          // at exactly the case the nudge exists for: duplicate a sticker in the
          // corner and the copy landed at the same point, so the button looked
          // like it had done nothing. Nudging inward keeps the copy visible and
          // on the image, which is also what the server requires of the position.
          x: nudge(source.x),
          y: nudge(source.y),
          // Keys hold positions, so a copy that kept them would play on top of the original. A
          // Static copy draws at its own opacity, not the key opacity the source was paused on.
          motion: undefined,
          shown: undefined,
        };

        // Appended and selected, the same as a fresh pickup: the copy is the one
        // being positioned now, and the handles belong to it.
        return { drafts: [...state.drafts, copy], selectedDraftId: copy.id };
      });

      return copyId;
    },

    move: (id, next) =>
      set((state) => {
        const index = state.drafts.findIndex((draft) => draft.id === id);
        if (index < 0) return state;

        const current = state.drafts[index];
        const moved: StickerDraft = {
          ...current,
          ...next,
          x: clamp(next.x ?? current.x, 0, 1),
          y: clamp(next.y ?? current.y, 0, 1),
          scale: clamp(
            next.scale ?? current.scale,
            STICKER_PLACEMENT_MIN_SCALE,
            STICKER_PLACEMENT_MAX_SCALE
          ),
          rotation: clamp(
            next.rotation ?? current.rotation,
            -STICKER_PLACEMENT_MAX_ROTATION,
            STICKER_PLACEMENT_MAX_ROTATION
          ),
          // Clamped like the rest, though nothing here can overshoot: the slider is
          // bounded and the flip is a toggle. It matters because the server refuses
          // rather than clamps below the floor, so a draft that got there some other
          // way would be refused at the purchase — after the Buzz confirmation.
          opacity: clamp(
            next.opacity ?? current.opacity,
            STICKER_PLACEMENT_MIN_OPACITY,
            STICKER_PLACEMENT_MAX_OPACITY
          ),
        };

        // Replaced in place rather than moved to the end: order is what the drafts
        // are drawn in, and reordering on move would make a sticker jump over its
        // neighbours mid-drag.
        const drafts = [...state.drafts];
        const posed = 'x' in next || 'y' in next || 'scale' in next || 'rotation' in next;
        drafts[index] = posed && moving(current) ? withKeyAt(moved, state.playheadMs) : moved;
        return { drafts };
      }),

    setPlayhead: (ms) =>
      set((state) => ({
        playheadMs: ms,
        drafts: state.drafts.map((draft) => (moving(draft) ? drawnAt(draft, ms) : draft)),
      })),

    setVideoPlaying: (videoPlaying) => set({ videoPlaying }),

    setMotion: (id, on) =>
      set((state) => ({
        drafts: state.drafts.map((draft) => {
          if (draft.id !== id) return draft;
          const keys = draft.motion?.keys.length
            ? draft.motion.keys
            : upsertKey([], state.playheadMs, draft);
          const next = { ...draft, motion: { on, keys } };
          // Static keeps the sticker where it is at the playhead; Movement draws it there.
          return on ? drawnAt(next, state.playheadMs) : { ...next, shown: undefined };
        }),
      })),

    setPrimaryLabel: (id, label) =>
      set((state) => {
        if ((state.primaryLabels[id] ?? null) === label) return state;
        const primaryLabels = { ...state.primaryLabels };
        if (label == null) delete primaryLabels[id];
        else primaryLabels[id] = label;
        return { primaryLabels };
      }),

    setReadyPlacement: (id, ready) =>
      set((state) => {
        const current = state.readyPlacements[id] ?? null;
        if (current === ready) return state;
        const readyPlacements = { ...state.readyPlacements };
        if (ready == null) delete readyPlacements[id];
        else readyPlacements[id] = ready;
        return { readyPlacements };
      }),

    setPlacingAll: (placingAll) => set({ placingAll }),

    setKeys: (id, keys) =>
      set((state) => ({
        drafts: state.drafts.map((draft) =>
          draft.id === id && draft.motion
            ? drawnAt({ ...draft, motion: { ...draft.motion, keys } }, state.playheadMs)
            : draft
        ),
      })),
  }));

const moving = (draft: StickerDraft) => !!draft.motion?.on && draft.motion.keys.length > 0;

/** The draft at its keys' pose for `ms`. */
function drawnAt(draft: StickerDraft, ms: number): StickerDraft {
  if (!draft.motion?.keys.length) return draft;
  const { pose, opacity } = poseAt(draft.motion.keys, ms);
  return { ...draft, ...pose, shown: opacity };
}

/** A sticker in Movement that was moved, sized or turned: its key at the playhead follows. */
function withKeyAt(draft: StickerDraft, ms: number): StickerDraft {
  if (!draft.motion) return draft;
  const { x, y, scale, rotation } = draft;
  return {
    ...draft,
    motion: {
      ...draft.motion,
      keys: upsertKey(draft.motion.keys, ms, { x, y, scale, rotation }, keyMinShown(draft.opacity)),
    },
  };
}

export const useStickerPlacementDraftStore = createDraftStore();
export type DraftStoreHook = typeof useStickerPlacementDraftStore;

/**
 * A second, private draft store for a host whose drafts are not stickers for sale
 * (Hat Turf hats). Sharing the global one would put a hat into the sticker tray's
 * session and the sticker layer would render it with a buy button.
 */
export const createStickerPlacementDraftStore = createDraftStore;

/** Which store `DraftSticker` and `useDraftGestures` read. The sticker one unless a host provides its own. */
export const DraftStoreContext = createContext<DraftStoreHook>(useStickerPlacementDraftStore);
export const useDraftStoreHook = () => useContext(DraftStoreContext);

/** The one carrying the handles and the buy button, if any. */
export const selectedDraft = (state: { drafts: StickerDraft[]; selectedDraftId: string | null }) =>
  state.drafts.find((draft) => draft.id === state.selectedDraftId) ?? null;

/**
 * Pointer position as a fraction of the media box.
 *
 * Measured live, never cached: the box moves with the sidebar, the viewport and
 * the carousel, and a stale rect silently offsets every later drag in a way that
 * reads as the sticker lagging the cursor.
 */
export function pointerToSurfaceFraction(
  clientX: number,
  clientY: number,
  store: DraftStoreHook = useStickerPlacementDraftStore
) {
  const surface = store.getState().surface;
  const bounds = surface?.getBoundingClientRect();
  if (!bounds?.width || !bounds.height) return null;

  return {
    x: clamp((clientX - bounds.left) / bounds.width, 0, 1),
    y: clamp((clientY - bounds.top) / bounds.height, 0, 1),
    bounds,
  };
}

/**
 * The same, but `null` when the pointer is outside the image rather than clamped
 * to its edge. Picking a sticker up from the tray happens *below* the image, and
 * clamping there would drop it on the bottom edge instead of somewhere sensible.
 */
export function pointerOverSurface(clientX: number, clientY: number) {
  const point = pointerToSurfaceFraction(clientX, clientY);
  if (!point) return null;
  const { bounds } = point;
  const inside =
    clientX >= bounds.left &&
    clientX <= bounds.right &&
    clientY >= bounds.top &&
    clientY <= bounds.bottom;
  return inside ? point : null;
}
