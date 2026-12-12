import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import type * as TrpcModule from '~/utils/trpc';
import type { PlacedSticker } from '~/components/Sticker/placement.util';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';

// The tree feed draws the Lift shadow once on the sticker layer rather than once per sticker:
// ~20 per-image drop-shadow passes per card were what made that feed scroll slowly. Every other
// surface keeps the per-sticker shadow.

const PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAEBgIApD5fRAAAAABJRU5ErkJggg==';

vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof TrpcModule>()),
  trpc: (await import('../../../test/trpcProxyStub')).makeTrpcProxy({
    'placement.getStickerTracks': { useQuery: () => ({ data: [] }) },
  }),
}));
const { StickerPlacementOverlay } = await import('~/components/Sticker/StickerPlacementOverlay');

const sticker = new Map([[9, { id: 9, name: 'Test', slug: 'test', url: PNG }]]);
const placed = {
  id: 1,
  imageId: 74,
  placerId: 3,
  ownerId: 99,
  status: 'Accepted',
  amount: 0,
  free: false,
  hasComment: false,
  isPending: false,
  placedAt: new Date(0),
  data: { cosmeticId: 9, x: 0.5, y: 0.5, scale: 0.2, rotation: 0, flip: false, opacity: 1 },
} as PlacedSticker;

async function render(liftOnLayer: boolean, placement: PlacedSticker = placed) {
  renderWithProviders(
    <div style={{ position: 'relative', width: 400, height: 400 }}>
      <StickerPlacementOverlay
        placements={[placement]}
        viewerId={99}
        sticker={sticker as never}
        surface="card"
        treatment="lift"
        liftOnLayer={liftOnLayer}
      />
    </div>
  );
  await expect.element(page.getByAltText(':test:')).toBeInTheDocument();
  const img = page.getByAltText(':test:').element() as HTMLElement;
  const layer = img.closest('.isolate') as HTMLElement;
  return { img: img.style.filter, layer: layer.style.filter };
}

describe('liftOnLayer', () => {
  test('draws the Lift shadow once on the layer and none on the sticker', async () => {
    const { img, layer } = await render(true);
    expect(img).toBe('');
    expect(layer).toContain('drop-shadow');
  });

  test('a pending sticker keeps drawing with no shadow at all', async () => {
    const { img, layer } = await render(true, { ...placed, isPending: true, status: 'Pending' });
    expect(img).toBe('');
    expect(layer).toBe('');
  });

  test('without it, each sticker keeps its own shadow and the layer has none', async () => {
    const { img, layer } = await render(false);
    expect(img).toContain('drop-shadow');
    expect(layer).toBe('');
  });
});
