import { expect, test } from 'vitest';
import { box, LOADABLE_IMAGE_DATA_URI, renderAtViewport } from '../../../../test/geometry-setup';
import { CosmeticSample } from '~/components/Shop/CosmeticSample';
import { constants } from '~/server/common/constants';
import { CosmeticType } from '~/shared/utils/prisma/enums';

const { sidebarWidth, sidebarArtHeight } = constants.profile;

// The sidebar draws the art over its whole 320×240 (4:3) area, so a sample drawing it any shorter
// crops the top and bottom of the 4:3 art creators are asked for.
test('a Sidebar Background sample draws the art over the whole 4:3 sample, as the sidebar does', async () => {
  await renderAtViewport(
    <div style={{ width: sidebarWidth }}>
      <CosmeticSample
        size="lg"
        cosmetic={{
          id: 1,
          name: 'Sidebar',
          type: CosmeticType.SidebarBackground,
          data: { url: LOADABLE_IMAGE_DATA_URI, type: 'image' },
        }}
      />
    </div>,
    { width: 1280, height: 800 }
  );

  const art = document.querySelector('[aria-hidden]') as HTMLElement;
  const sample = box(art.parentElement as HTMLElement);
  expect(sample.width).toBe(sidebarWidth);
  expect(sample.height).toBe(sidebarArtHeight);
  expect(box(art)).toEqual(sample);
});
