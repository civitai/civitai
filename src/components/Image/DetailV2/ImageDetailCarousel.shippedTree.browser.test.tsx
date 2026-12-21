import type { ReactElement } from 'react';
import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { constants } from '~/server/common/constants';
import { makeTrpcProxy } from '../../../../test/trpcProxyStub';
import { renderWithProviders } from '../../../../test/component-setup';

/**
 * A shipped line tree's feed card always draws its ornaments (`ImagesCard`, `revealStickers`), so
 * its image page must too, or the tree opens bare under a viewer whose sticker toggle is off
 * (hq:holiday_tree_image_t1yk).
 */

const SHIPPED_TREE_ID = 152935471;

vi.mock('~/utils/trpc', async (o) => ({
  ...(await o<object>()),
  trpc: makeTrpcProxy({
    'event.getAccess': { useQuery: () => ({ data: 'open' }) },
    'treeFarm.getTreeCards': {
      useQuery: (input: { imageIds: number[] }, opts: { enabled?: boolean }) => ({
        data:
          opts.enabled && input.imageIds.includes(SHIPPED_TREE_ID)
            ? { [SHIPPED_TREE_ID]: { imageId: SHIPPED_TREE_ID } }
            : undefined,
      }),
    },
  }),
}));
vi.mock('~/providers/FeatureFlagsProvider', async (o) => ({
  ...(await o<object>()),
  useFeatureFlags: () => ({ treeFarm2026: true }),
}));
vi.mock('~/components/ImageGuard/ImageGuard2', async (o) => ({
  ...(await o<object>()),
  ImageGuardContent: ({ children }: { children: (show: boolean) => ReactElement | null }) =>
    children(true),
}));
vi.mock('~/components/Sticker/ImageStickerOverlay', () => ({
  ImageStickerOverlay: ({ alwaysShow }: { alwaysShow?: boolean }) => (
    <div data-testid="sticker-overlay" data-always-show={String(!!alwaysShow)} />
  ),
}));
vi.mock('~/components/Cosmetics/EventDecoration/DrawnMediaHat', async (o) => ({
  ...(await o<object>()),
  DrawnMediaHat: () => null,
}));
vi.mock('~/components/ImageHash/ImageHash', async (o) => ({
  ...(await o<object>()),
  MediaHash: () => null,
}));

import { ImageDetailCarousel } from '~/components/Image/DetailV2/ImageDetailCarousel';

const noop = () => undefined;

async function overlayAlwaysShows(image: { id: number; userId: number }) {
  await page.viewport(1200, 800);
  renderWithProviders(
    <div style={{ width: 400, height: 300, display: 'flex' }}>
      <ImageDetailCarousel
        images={[
          {
            id: image.id,
            name: 'tree.png',
            url: `key-${image.id}`,
            nsfwLevel: 1,
            height: 600,
            width: 400,
            type: 'image',
            user: { id: image.userId },
          },
        ]}
        index={0}
        next={noop}
        previous={noop}
        canNavigate={false}
      />
    </div>
  );
  const overlay = page.getByTestId('sticker-overlay');
  await expect.element(overlay).toBeInTheDocument();
  return overlay.element().getAttribute('data-always-show');
}

describe('the image page draws a shipped tree’s ornaments whatever the sticker toggle says', () => {
  test('a shipped line tree', async () => {
    expect(
      await overlayAlwaysShows({ id: SHIPPED_TREE_ID, userId: constants.system.officialUserId })
    ).toBe('true');
  });

  test('another image by the official account is left to the toggle', async () => {
    expect(await overlayAlwaysShows({ id: 4201, userId: constants.system.officialUserId })).toBe(
      'false'
    );
  });

  test('the same id under another owner is left to the toggle', async () => {
    expect(await overlayAlwaysShows({ id: SHIPPED_TREE_ID, userId: 5 })).toBe('false');
  });
});
