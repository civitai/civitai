import { afterEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { installTrpcWire, renderWithTrpcWire } from '../../../../test/trpcWireHarness';
import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
import { BrowsingLevelProvider } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { HiddenPreferencesProvider } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import { IntersectionObserverProvider } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { ModelCarousel } from '~/components/Model/ModelCarousel/ModelCarousel';
import { BrowsingSettingsAddonsProvider } from '~/providers/BrowsingSettingsAddonsProvider';

// The first carousel picture is the model page's most common LCP element. It must reach the DOM as
// `<img loading="eager" fetchpriority="high">`, and no other slide may: every priority image
// competes with the others for the same bandwidth.
//
// Real modules all the way down (ModelCarousel → ImageGuard2 → ImagePreview → EdgeMedia →
// EdgeImage, under the app's real providers and tRPC client); the only fake is the network, which
// answers the carousel's images query. Browser mode: the second slide renders only once the
// carousel has measured which slides are in view, and a priority on it is exactly the mistake this
// file exists to catch.

const image = (id: number) => ({
  id,
  type: 'image',
  url: `0a1b2c3d-0000-4000-8000-00000000c00${id}`,
  name: `picture-${id}`,
  width: 800,
  height: 600,
  hash: null,
  nsfwLevel: 1,
  hasMeta: false,
  hasPositivePrompt: false,
  onSite: false,
  remixOfId: null,
  metadata: {},
  reactions: [],
  stats: {
    likeCountAllTime: 0,
    laughCountAllTime: 0,
    heartCountAllTime: 0,
    cryCountAllTime: 0,
    commentCountAllTime: 0,
    collectedCountAllTime: 0,
    tippedAmountCountAllTime: 0,
    dislikeCountAllTime: 0,
    viewCountAllTime: 0,
  },
  user: {
    id: 9,
    username: 'maker',
    image: null,
    deletedAt: null,
    cosmetics: [],
    profilePicture: null,
  },
  userId: 9,
  tagIds: [],
  postId: 100 + id,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  publishedAt: new Date('2026-01-01T00:00:00Z'),
  availability: 'Public',
  poi: false,
  minor: false,
  acceptableMinor: false,
  needsReview: null,
  ingestion: 'Scanned',
  eventDecoration: null,
});
// Ids 7, 3, 5: the first slide is neither the lowest nor the highest id, so a priority keyed on the
// id rather than the slide position cannot pass.
const IMAGES = [image(7), image(3), image(5)];

let wire: ReturnType<typeof installTrpcWire> | undefined;
afterEach(() => wire?.restore());

/** The rendered carousel pictures, keyed by the image id their edge URL carries. */
function pictures() {
  const byId = new Map<number, HTMLImageElement>();
  for (const img of document.querySelectorAll<HTMLImageElement>('img')) {
    const id = IMAGES.find((i) => img.getAttribute('src')?.includes(i.url))?.id;
    if (id !== undefined && !byId.has(id)) byId.set(id, img);
  }
  return byId;
}

describe('model page carousel: the first picture is the LCP candidate', () => {
  test('only the first slide is fetched eagerly at high priority', async () => {
    // Desktop: two slides are in view, so the second slide's picture is rendered too.
    await page.viewport(1100, 800);
    wire = installTrpcWire({
      'image.getInfinite': () => ({ items: IMAGES, nextCursor: undefined }),
      'hiddenPreferences.getHidden': () => ({
        hiddenImages: [],
        hiddenTags: [],
        hiddenModels: [],
        hiddenUsers: [],
        blockedUsers: [],
        blockedByUsers: [],
      }),
    });
    renderWithTrpcWire(
      // The providers `_app` mounts above every page, in its order.
      <BrowsingLevelProvider>
        <BrowsingSettingsAddonsProvider>
          <HiddenPreferencesProvider>
            <IntersectionObserverProvider>
              {/* BaseLayout's page container, which the carousel sizes its slides against. */}
              <ContainerProvider containerName="main" style={{ width: 1000 }}>
                <ModelCarousel modelId={1} modelVersionId={2} modelUserId={9} limit={3} />
              </ContainerProvider>
            </IntersectionObserverProvider>
          </HiddenPreferencesProvider>
        </BrowsingSettingsAddonsProvider>
      </BrowsingLevelProvider>,
      { viewer: { id: 1, username: 'viewer' }, flags: {} }
    );
    await vi.waitFor(() => expect(pictures().has(3)).toBe(true), { timeout: 5000 });

    // The carousel's own query went over the wire for this version.
    expect(wire.callsTo('image.getInfinite')[0]?.input).toMatchObject({ modelVersionId: 2 });

    const first = pictures().get(7);
    const second = pictures().get(3);
    expect(first?.getAttribute('fetchpriority')).toBe('high');
    expect(first?.getAttribute('loading')).toBe('eager');
    expect(second?.hasAttribute('fetchpriority')).toBe(false);
    expect(second?.getAttribute('loading')).not.toBe('eager');
    // Exactly one priority picture in the whole carousel.
    expect(document.querySelectorAll('img[fetchpriority="high"]')).toHaveLength(1);
  });
});
