import { afterEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { installTrpcWire, renderWithTrpcWire } from '../../../../test/trpcWireHarness';
import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
import { BrowsingLevelProvider } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { HiddenPreferencesProvider } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import { IntersectionObserverProvider } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { ModelCarousel } from '~/components/Model/ModelCarousel/ModelCarousel';
import {
  CAROUSEL_CREATOR_ID,
  CAROUSEL_IMAGES,
  firstSlideSrc,
  firstSlideSrcSet,
  NOTHING_HIDDEN,
  secondSlideSrc,
} from '~/components/Model/ModelCarousel/__tests__/model-carousel-main-image.fixtures';
import { BrowsingSettingsAddonsProvider } from '~/providers/BrowsingSettingsAddonsProvider';
import { env } from '~/env/client';

/**
 * The other side of the model page's shell preload: the `<img>` the REAL carousel renders for its
 * first slide requests exactly the `src` and `srcset` written out in
 * `model-carousel-main-image.fixtures.ts` — the same literals the page-data endpoint's test
 * (`model-detail.endpoint.test.ts`) pins its `X-Civ-Main-Image` headers to, for the same images. A
 * preload naming anything else is a second download.
 *
 * Real modules all the way down (ModelCarousel → ImageGuard2 → ImagePreview → EdgeMedia2 →
 * EdgeMedia → EdgeImage, under the app's real providers and tRPC client); the only fake is the
 * network, which answers the carousel's images query and the hidden preferences. On a phone width
 * and on a desktop one: the page puts the carousel in a different column per layout, and the
 * request must not change with it.
 */

let wire: ReturnType<typeof installTrpcWire> | undefined;
afterEach(() => wire?.restore());

const LOCATION = env.NEXT_PUBLIC_IMAGE_LOCATION;

function renderCarousel({
  flags = {},
  hidden = NOTHING_HIDDEN,
  initialMobile,
  width,
}: {
  flags?: Record<string, boolean>;
  hidden?: typeof NOTHING_HIDDEN;
  initialMobile: boolean;
  width: number;
}) {
  wire = installTrpcWire({
    'image.getInfinite': () => ({ items: CAROUSEL_IMAGES, nextCursor: undefined }),
    'hiddenPreferences.getHidden': () => hidden,
  });
  renderWithTrpcWire(
    // The providers `_app` mounts above every page, in its order.
    <BrowsingLevelProvider>
      <BrowsingSettingsAddonsProvider>
        <HiddenPreferencesProvider>
          <IntersectionObserverProvider>
            <ContainerProvider containerName="main" style={{ width }}>
              <ModelCarousel
                modelId={4201}
                modelVersionId={9301}
                modelUserId={CAROUSEL_CREATOR_ID}
                limit={3}
                initialMobile={initialMobile}
              />
            </ContainerProvider>
          </IntersectionObserverProvider>
        </HiddenPreferencesProvider>
      </BrowsingSettingsAddonsProvider>
    </BrowsingLevelProvider>,
    { viewer: { id: 1, username: 'viewer' }, flags }
  );
}

/** The first slide's picture: the one fetched at high priority (pinned as the first slide by
 *  `ModelCarouselPriority.browser.test.tsx`). */
async function firstPicture() {
  await vi.waitFor(
    () => expect(document.querySelector('img[fetchpriority="high"]')).not.toBeNull(),
    { timeout: 5000 }
  );
  return document.querySelector<HTMLImageElement>('img[fetchpriority="high"]')!;
}

const LAYOUTS = [
  { name: 'desktop', viewportWidth: 1100, viewportHeight: 800, width: 1000, initialMobile: false },
  { name: 'phone', viewportWidth: 390, viewportHeight: 844, width: 390, initialMobile: true },
] as const;

describe.each(LAYOUTS)('model carousel first slide request — $name', (layout) => {
  test('the src the page data names, and no srcset', async () => {
    await page.viewport(layout.viewportWidth, layout.viewportHeight);
    renderCarousel(layout);
    const img = await firstPicture();
    expect(img.getAttribute('src')).toBe(firstSlideSrc(LOCATION));
    expect(img.hasAttribute('srcset')).toBe(false);
  });

  test('under hiDpiPreviews: the src and the srcset the page data names', async () => {
    await page.viewport(layout.viewportWidth, layout.viewportHeight);
    renderCarousel({ ...layout, flags: { hiDpiPreviews: true } });
    const img = await firstPicture();
    expect(img.getAttribute('src')).toBe(firstSlideSrc(LOCATION));
    expect(img.getAttribute('srcset')).toBe(firstSlideSrcSet(LOCATION));
  });

  test('an image the viewer hid: the next one is the first slide', async () => {
    await page.viewport(layout.viewportWidth, layout.viewportHeight);
    renderCarousel({
      ...layout,
      hidden: { ...NOTHING_HIDDEN, hiddenImages: [{ id: CAROUSEL_IMAGES[0].id, hidden: true }] },
    });
    const img = await firstPicture();
    expect(img.getAttribute('src')).toBe(secondSlideSrc(LOCATION));
  });
});
