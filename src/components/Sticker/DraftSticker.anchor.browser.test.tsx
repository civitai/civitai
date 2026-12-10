import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type * as PlacementUtil from '~/components/Sticker/placement.util';
import type * as StickerUtil from '~/components/Sticker/sticker.util';
import type * as CosmeticShopUtil from '~/components/CosmeticShop/cosmetic-shop.util';
import type * as Trpc from '~/utils/trpc';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';
import { makeTrpcProxy } from '../../../test/trpcProxyStub';
import { useStickerPlacementDraftStore } from '~/store/sticker-placement-draft.store';
import { KNOB_OFFSET } from '~/components/Sticker/draft-gesture';

/**
 * A sticker with an `anchor` (an ornament's hanger) is placed by that point, not its centre:
 * the draft's x/y is where the hanger sits, rotation turns about it, and a resize keeps the
 * opposite corner still.
 */
const IMAGE_ID = 74;
const COSMETIC_ID = 85;
const W = 400;
const H = 300;
const AT = { x: 0.3, y: 0.4 };
const ANCHOR = { x: 0, y: -0.4 };
// Mutable so a case can hang the artwork off-centre sideways; reset before each.
const art = { id: COSMETIC_ID, name: 'Bauble', slug: 'bauble', url: 'bauble.png', anchor: ANCHOR };

vi.mock('~/components/Sticker/treatments/useStickerTreatment', () => ({
  useStickerTreatment: () => 'none',
}));
vi.mock('~/components/Buzz/useAvailableBuzz', () => ({ useAvailableBuzz: () => ['yellow'] }));
vi.mock('~/components/Buzz/BuzzTransactionButton', () => ({
  BuzzTransactionButton: ({ label }: { label: string }) => <button type="button">{label}</button>,
}));
vi.mock('~/components/CosmeticShop/cosmetic-shop.util', async (importOriginal) => ({
  ...(await importOriginal<typeof CosmeticShopUtil>()),
  useMutateCosmeticShop: () => ({ purchaseShopItem: vi.fn(), purchasingShopItem: false }),
}));
vi.mock('~/components/Sticker/placement.util', async (importOriginal) => ({
  ...(await importOriginal<typeof PlacementUtil>()),
  useCreateStickerPlacement: () => ({ mutate: vi.fn(), isPending: false }),
  useImagePlacementSpace: () => ({ space: { price: 0, settings: { maxScale: 0.5 } } }),
  useFreePlacementStanding: () => ({ standing: undefined }),
}));
vi.mock('~/components/Sticker/sticker.util', async (importOriginal) => ({
  ...(await importOriginal<typeof StickerUtil>()),
  useOwnedSticker: () => ({ sticker: [art] }),
  useStickerCosmetics: () => ({ sticker: [] }),
  useStickerRefill: () => () => undefined,
  useBuyStickerUses: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof Trpc>()),
  trpc: makeTrpcProxy({ 'cosmetic.getStickerBalances': { useQuery: () => ({ data: undefined }) } }),
}));

const { DraftStickerLayer } = await import('~/components/Sticker/DraftStickerLayer');

const pointer = (type: string, at: { x: number; y: number }, target: EventTarget) =>
  target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      clientX: at.x,
      clientY: at.y,
    })
  );

// Component tests load no stylesheet: these rules give the draft its positioning and the
// artwork a size. A portrait shape makes the anchor's height offset differ from its width offset.
let unstyle = () => undefined as void;
beforeEach(() => {
  const style = document.createElement('style');
  style.textContent =
    '.anchor-sized .absolute { position: absolute; } .anchor-sized .relative { position: relative; } ' +
    '.anchor-sized img { display: block; width: 100% !important; height: auto !important; aspect-ratio: 2 / 3; }';
  document.head.appendChild(style);
  unstyle = () => style.remove();
  art.anchor = ANCHOR;
  useStickerPlacementDraftStore.setState({
    drafts: [],
    selectedDraftId: null,
    targetImageId: null,
    videoPlaying: false,
    previewing: false,
    trayOpen: false,
  });
});
afterEach(() => unstyle());

const renderDraft = async () => {
  renderWithProviders(
    <div
      data-testid="surface"
      className="anchor-sized"
      ref={(element) => useStickerPlacementDraftStore.getState().setSurface(element)}
      style={{ position: 'relative', width: W, height: H }}
    >
      <DraftStickerLayer />
    </div>,
    { user: { id: 7 } }
  );
  useStickerPlacementDraftStore.setState({ targetImageId: IMAGE_ID });
  useStickerPlacementDraftStore.getState().begin(COSMETIC_ID, AT, 0.5);

  const body = await vi.waitFor(() => {
    const el = document.querySelector<HTMLElement>(
      '[aria-label="Sticker position: arrow keys to move"]'
    );
    if (!el || el.offsetHeight === 0) throw new Error('no sized draft yet');
    return el;
  });
  const surface = document.querySelector('[data-testid="surface"]')!.getBoundingClientRect();
  const pin = { x: surface.left + AT.x * W, y: surface.top + AT.y * H };
  const draftId = useStickerPlacementDraftStore.getState().drafts[0].id;
  return { body, pin, draftId };
};

describe('a sticker with an anchor', () => {
  test('puts its anchor point at the placement x/y', async () => {
    const { body, pin } = await renderDraft();
    const rect = body.getBoundingClientRect();

    expect(rect.left + rect.width / 2 + ANCHOR.x * rect.width).toBeCloseTo(pin.x, 0);
    expect(rect.top + rect.height / 2 + ANCHOR.y * rect.height).toBeCloseTo(pin.y, 0);
  });

  test('rotates about its anchor', async () => {
    const { body, pin, draftId } = await renderDraft();
    const height = body.offsetHeight;

    useStickerPlacementDraftStore.getState().move(draftId, { rotation: 90 });
    await expect.poll(() => body.style.transform).toBe('rotate(90deg)');

    // Turned a quarter clockwise about the hanger, the centre swings from below it to its left.
    const rect = body.getBoundingClientRect();
    expect(rect.left + rect.width / 2).toBeCloseTo(pin.x + ANCHOR.y * height, 0);
    expect(rect.top + rect.height / 2).toBeCloseTo(pin.y, 0);
  });

  test('keeps the opposite corner still while resizing from a corner', async () => {
    const { body } = await renderDraft();
    const before = body.getBoundingClientRect();
    const handle = body.querySelector<HTMLElement>(
      'span.cursor-nwse-resize.-bottom-1\\.5.-right-1\\.5'
    );
    expect(handle).not.toBeNull();

    // The bottom-right corner of the unrotated artwork, which the handle sits on.
    const grab = { x: before.right - 1, y: before.bottom - 1 };
    pointer('pointerdown', grab, handle!);
    const end = { x: grab.x + 30, y: grab.y + 45 };
    pointer('pointermove', end, window);
    pointer('pointerup', end, window);

    await expect.poll(() => body.getBoundingClientRect().width).toBeGreaterThan(before.width + 15);
    const after = body.getBoundingClientRect();
    expect(after.left).toBeCloseTo(before.left, 0);
    expect(after.top).toBeCloseTo(before.top, 0);
  });

  test('a flipped sticker stays pinned by its drawn hanger, which flipping moved to the other side', async () => {
    art.anchor = { x: 0.3, y: -0.4 };
    const { body, pin, draftId } = await renderDraft();

    useStickerPlacementDraftStore.getState().move(draftId, { flip: true });
    await expect
      .poll(() => getComputedStyle(body).getPropertyValue('--sticker-anchor-x').trim())
      .toBe('-30%');

    const rect = body.getBoundingClientRect();
    expect(rect.left + rect.width / 2 - 0.3 * rect.width).toBeCloseTo(pin.x, 0);
    expect(rect.top + rect.height / 2 - 0.4 * rect.height).toBeCloseTo(pin.y, 0);
  });

  test('grabbing the rotate knob of a sideways-anchored sticker does not turn it', async () => {
    art.anchor = { x: 0.4, y: 0 };
    const { body, draftId } = await renderDraft();
    const knob = body.querySelector<HTMLElement>('[data-testid="draft-rotate-knob"]');
    expect(knob).not.toBeNull();

    // Where the knob is drawn: KNOB_OFFSET of the height above the top-centre, left of the pivot.
    const rect = body.getBoundingClientRect();
    const grab = { x: rect.left + rect.width / 2, y: rect.top - KNOB_OFFSET * rect.height };
    pointer('pointerdown', grab, knob!);
    pointer('pointermove', { x: grab.x + 1, y: grab.y }, window);
    pointer('pointermove', { x: grab.x + 2, y: grab.y }, window);
    pointer('pointerup', { x: grab.x + 2, y: grab.y }, window);

    const rotation = useStickerPlacementDraftStore
      .getState()
      .drafts.find((d) => d.id === draftId)!.rotation;
    expect(Math.abs(rotation)).toBeLessThan(3);
  });
});
