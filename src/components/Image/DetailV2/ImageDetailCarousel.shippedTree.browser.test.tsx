import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { constants } from '~/server/common/constants';
import { ImageDetailCarousel } from '~/components/Image/DetailV2/ImageDetailCarousel';
import { useStickerRevealStore } from '~/store/sticker-reveal.store';
import { renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';

/**
 * A shipped line tree's feed card always draws its ornaments (`ImagesCard`, `revealStickers`), so
 * its image page must too, or the tree opens bare under a viewer whose sticker toggle is off
 * (hq:holiday_tree_image_t1yk). Signed out with the toggle off, the overlay asks for placements
 * only when it is told to draw them whatever the toggle says, so that request is the signal.
 */

const SHIPPED_TREE_ID = 152935471;
const PLACEMENTS = 'placement.getStickerPlacementsAndCounts';
const noop = () => undefined;

async function requestedPaths(imageId: number) {
  const paths: string[] = [];
  const answer = (path: string, input: unknown) => {
    paths.push(path);
    if (path === 'event.getAccess') return 'open';
    if (path === 'treeFarm.getTreeCards') {
      const { imageIds } = input as { imageIds: number[] };
      return imageIds.includes(SHIPPED_TREE_ID) ? { [SHIPPED_TREE_ID]: { imageId } } : {};
    }
    return undefined;
  };
  await page.viewport(1200, 800);
  renderWithProviders(
    <ScriptedTrpcNetwork answer={answer}>
      <div style={{ width: 400, height: 300, display: 'flex' }}>
        <ImageDetailCarousel
          images={[
            {
              id: imageId,
              name: 'tree.png',
              url: `key-${imageId}`,
              nsfwLevel: 1,
              height: 600,
              width: 400,
              type: 'image',
              user: { id: constants.system.officialUserId },
            },
          ]}
          index={0}
          next={noop}
          previous={noop}
          canNavigate={false}
        />
      </div>
    </ScriptedTrpcNetwork>,
    { flags: { treeFarm2026: true } }
  );
  await vi.waitFor(() => {
    if (!paths.includes('treeFarm.getTreeCards')) throw new Error('tree lookup not sent yet');
  });
  return paths;
}

describe('the image page draws a shipped tree’s ornaments whatever the sticker toggle says', () => {
  // The toggle persists in localStorage, which test files in one browser session share.
  beforeEach(() => useStickerRevealStore.getState().setRevealed(false));

  test('a shipped line tree loads its placements for a signed-out viewer', async () => {
    const paths = await requestedPaths(SHIPPED_TREE_ID);
    await vi.waitFor(() => expect(paths).toContain(PLACEMENTS));
  });

  test('another image by the official account is left to the toggle', async () => {
    const paths = await requestedPaths(4201);
    // An absence needs a wait. The case above sends its request within a render or two of the
    // lookup's answer, so this is many times that.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(paths).not.toContain(PLACEMENTS);
  });
});
