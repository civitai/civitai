import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { box, LOADABLE_IMAGE_DATA_URI, renderAtViewport } from '../../../../test/geometry-setup';
import { ProfileCoverFill } from '~/components/Profile/ProfileCoverFill';

// Wider than the 1920px the cover requests from the image CDN, as on the reporter's ultrawide screen.
const ULTRAWIDE = { width: 2560, height: 900 } as const;

describe('ProfileCoverFill', () => {
  test('fills a column wider than the 1920px it requests', async () => {
    await renderAtViewport(
      <div data-testid="cover-box" className="relative h-[400px] w-full">
        <ProfileCoverFill
          image={{ id: 1, url: LOADABLE_IMAGE_DATA_URI, name: 'cover', type: 'image', width: 4000 }}
        />
      </div>,
      ULTRAWIDE
    );
    const image = page.getByAltText('cover');
    await expect.element(image).toBeInTheDocument();

    const coverBox = box(page.getByTestId('cover-box').element());
    expect(coverBox.width).toBe(ULTRAWIDE.width);
    expect(box(image.element()).width).toBe(coverBox.width);
  });
});
