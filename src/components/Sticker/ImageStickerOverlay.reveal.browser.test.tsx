import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import type * as PlacementUtil from '~/components/Sticker/placement.util';
import type * as RevealStore from '~/store/sticker-reveal.store';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';

const IMAGE_ID = 74;
const pose = { x: 0.5, y: 0.5, scale: 0.25, rotation: 0 };

const { flags, tracksQuery, historyStep } = vi.hoisted(() => ({
  flags: { stickerVideoTracks: true },
  tracksQuery: vi.fn(),
  historyStep: { value: null as number | null },
}));

vi.mock('~/store/sticker-history.store', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useStickerHistoryStep: () => historyStep.value,
}));

vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useFeatureFlags: () => flags,
}));
vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  trpc: (await import('../../../test/trpcProxyStub')).makeTrpcProxy({
    'placement.getStickerTracks': { useQuery: tracksQuery },
  }),
}));
vi.mock('~/store/sticker-reveal.store', async (importOriginal) => ({
  ...(await importOriginal<typeof RevealStore>()),
  useStickerRevealStore: (select: (state: { revealed: boolean; forced: boolean }) => unknown) =>
    select({ revealed: true, forced: false }),
}));
vi.mock('~/components/Sticker/placement.util', async (importOriginal) => ({
  ...(await importOriginal<typeof PlacementUtil>()),
  useStickerPlacements: () => ({
    byImage: new Map([[IMAGE_ID, [{ id: 1, imageId: IMAGE_ID, isPending: false, data: pose }]]]),
  }),
}));
vi.mock('~/components/Sticker/treatments/useStickerTreatment', () => ({
  useStickerTreatment: () => 'none',
}));
vi.mock('~/components/Sticker/DraftStickerLayer', () => ({ DraftStickerLayer: () => null }));
vi.mock('~/components/Sticker/StickerPlacementOverlay', () => ({
  StickerPlacementOverlay: ({ armed }: { armed?: boolean }) => (
    <div data-testid="armed">{armed ? 'armed' : 'held'}</div>
  ),
}));

tracksQuery.mockReturnValue({ data: [] });

const { ImageStickerOverlay } = await import('~/components/Sticker/ImageStickerOverlay');

/** Arrive at the image, scroll it fully off screen, and come back. */
async function leaveAndReturn(revealOnce: boolean) {
  renderWithProviders(
    <div>
      <div style={{ position: 'relative', width: 200, height: 200 }}>
        <video data-testid="media" style={{ width: 200, height: 200 }} />
        <ImageStickerOverlay imageId={IMAGE_ID} revealOnce={revealOnce} />
      </div>
      <div style={{ height: 3000 }} />
    </div>,
    { user: { id: 7 } }
  );
  const armed = page.getByTestId('armed');
  await expect.element(armed).toHaveTextContent('armed');
  window.scrollTo(0, 2500);
  return armed;
}

describe('the reveal on coming back to an image', () => {
  test('replays by default: leaving the screen holds the stickers again', async () => {
    const armed = await leaveAndReturn(false);
    await expect.element(armed).toHaveTextContent('held');
    window.scrollTo(0, 0);
    await expect.element(armed).toHaveTextContent('armed');
  });

  test('with revealOnce, leaving the screen leaves them shown', async () => {
    const armed = await leaveAndReturn(true);
    // Long enough for the observer to report the exit it would have disarmed on.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(armed.element().textContent).toBe('armed');
    window.scrollTo(0, 0);
    await expect.element(armed).toHaveTextContent('armed');
  });
});
