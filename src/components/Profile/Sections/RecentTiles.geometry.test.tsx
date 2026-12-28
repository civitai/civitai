import { describe, expect, test } from 'vitest';
import { box, renderAtViewport } from '../../../../test/geometry-setup';
import { getRecentTileLayout } from '~/components/Profile/Sections/recent-section.utils';
import { RecentTiles } from './RecentSection';

const VIEWPORT = { width: 1440, height: 900 };

// A card sizes itself by its aspect ratio, as AspectRatioImageCard does.
const tile = (testId: string, ratio: number) => (
  <div data-testid={testId} style={{ aspectRatio: String(ratio), width: '100%' }} />
);
const actions = (testId: string) => <div data-testid={testId} style={{ height: 30 }} />;

const el = (testId: string) => document.querySelector(`[data-testid="${testId}"]`)!;
const rect = (testId: string) => box(el(testId));

async function renderAt(width: number, source: { width: number; height: number }) {
  const layout = getRecentTileLayout(source);
  const { observed } = await renderAtViewport(
    <div className="@container" style={{ width }}>
      <RecentTiles
        columns={layout.columns}
        image={tile('image', layout.imageRatio)}
        imageActions={actions('image-actions')}
        article={tile('article', layout.articleRatio)}
        articleActions={actions('article-actions')}
      />
    </div>,
    VIEWPORT
  );
  expect(observed).toEqual(VIEWPORT);
  // Unstyled divs also stack at full width; a grid proves the Tailwind cascade loaded.
  expect(getComputedStyle(el('image').parentElement!.parentElement!).display).toBe('grid');
  await expect.poll(() => rect('image').height).toBeGreaterThan(0);
}

describe('RecentTiles', () => {
  // 900 is a 1280px laptop's profile column beside the 320px sidebar.
  test.each([
    [800, { width: 1920, height: 1080 }],
    [900, { width: 1920, height: 1080 }],
    [900, { width: 832, height: 1216 }],
    [1100, { width: 1920, height: 1080 }],
  ])(
    'at %ipx the image and article sit side by side on one top and bottom edge',
    async (width, source) => {
      await renderAt(width, source);
      const image = rect('image');
      const article = rect('article');

      expect(article.left).toBeGreaterThanOrEqual(image.right);
      expect(article.top).toBeCloseTo(image.top, 0);
      expect(article.bottom).toBeCloseTo(image.bottom, 0);
      expect(rect('article-actions').left).toBeCloseTo(article.left, 0);
      expect(rect('article-actions').top).toBeCloseTo(rect('image-actions').top, 0);
    }
  );

  test('below the small breakpoint the article stacks under the image at full width', async () => {
    await renderAt(600, { width: 1920, height: 1080 });
    const image = rect('image');
    const article = rect('article');

    expect(article.width).toBeCloseTo(image.width, 0);
    expect(article.top).toBeGreaterThan(image.bottom);
  });
});
