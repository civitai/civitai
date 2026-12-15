import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { AspectRatioImageCard } from '~/components/CardTemplates/AspectRatioImageCard';
import { IntersectionObserverProvider } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { PostsCard } from '~/components/Post/Infinite/PostsCard';
import { UserAvatarProfilePicture } from '~/components/UserAvatar/UserAvatarProfilePicture';
import { NsfwLevel } from '~/server/common/enums';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import { MediaType } from '~/shared/utils/prisma/enums';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';
import { LOADABLE_IMAGE_DATA_URI, renderWithProviders } from '../../../test/component-setup';

// The feed's first row is on screen when the page first paints, and one of its images is usually
// the page's Largest Contentful Paint. Feed cards are rendered in the browser, after the feed's
// data arrives, so the earliest an image can start loading is the commit that mounts its card.
//
// `AspectRatioImageCard` mounted no media at all until the visibility observer reported the card,
// which takes a frame and another render after that commit — on a busy main thread, hundreds of
// milliseconds of the LCP image doing nothing. A `priority` card mounts its media in the card's own
// commit and asks for it at high fetch priority; every other card is unchanged.

/** An observer that reports nothing until a test calls `intersectAll`: "not reported yet". */
class StubObserver {
  static instances: StubObserver[] = [];
  targets = new Set<Element>();
  constructor(private callback: IntersectionObserverCallback) {
    StubObserver.instances.push(this);
  }
  observe(target: Element) {
    this.targets.add(target);
  }
  unobserve(target: Element) {
    this.targets.delete(target);
  }
  disconnect() {
    this.targets.clear();
  }
  takeRecords() {
    return [];
  }
}

function intersectAll() {
  for (const observer of StubObserver.instances) {
    const entries = [...observer.targets].map(
      (target) => ({ target, isIntersecting: true } as unknown as IntersectionObserverEntry)
    );
    if (entries.length)
      (observer as unknown as { callback: IntersectionObserverCallback }).callback(
        entries,
        observer as unknown as IntersectionObserver
      );
  }
}

/** Every card `<img>` as it was at the moment it was inserted, so a later load error cannot hide it. */
type MountedImage = { id: string | null; loading: string | null; fetchpriority: string | null };
const mounted: MountedImage[] = [];
const imgObserver = new MutationObserver((mutations) => {
  for (const { addedNodes } of mutations)
    for (const node of addedNodes)
      if (node instanceof Element)
        for (const img of [node, ...node.querySelectorAll('img')])
          if (img instanceof HTMLImageElement)
            mounted.push({
              id: img.closest('[data-card]')?.getAttribute('data-card') ?? null,
              loading: img.getAttribute('loading'),
              fetchpriority: img.getAttribute('fetchpriority'),
            });
});
imgObserver.observe(document.body, { childList: true, subtree: true });

const mountedFor = (id: string) => mounted.filter((img) => img.id === id);

function imageAt(id: number) {
  return {
    id,
    url: LOADABLE_IMAGE_DATA_URI,
    type: MediaType.image,
    name: `image-${id}.jpeg`,
    metadata: null,
    nsfwLevel: NsfwLevel.PG,
    userId: 2,
    hash: null,
    width: 450,
    height: 600,
  };
}

function renderCards(ui: React.ReactElement) {
  return renderWithProviders(
    <ScriptedTrpcNetwork answer={() => undefined}>
      <BrowserSettingsProvider>
        <IntersectionObserverProvider>
          <div style={{ width: 300 }}>{ui}</div>
        </IntersectionObserverProvider>
      </BrowserSettingsProvider>
    </ScriptedTrpcNetwork>
  );
}

beforeEach(() => {
  mounted.length = 0;
  StubObserver.instances = [];
  vi.stubGlobal('IntersectionObserver', StubObserver);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('AspectRatioImageCard priority', () => {
  test('a first-row card mounts its image, eager and high priority, before the observer reports', async () => {
    renderCards(
      <>
        <div data-card="first-row">
          <AspectRatioImageCard href="/models/1" alt="First row" image={imageAt(1)} priority />
        </div>
        <div data-card="below">
          <AspectRatioImageCard href="/models/2" alt="Below" image={imageAt(2)} />
        </div>
      </>
    );

    await expect
      .poll(() => mountedFor('first-row'), { timeout: 5000 })
      .toEqual([{ id: 'first-row', loading: 'eager', fetchpriority: 'high' }]);
    // Both cards rendered in the same commit, so the other card's absence is not a timing gap:
    // without `priority` the card still waits for the observer.
    expect(mountedFor('below')).toEqual([]);
  });

  // Mounting the image early only helps the LCP if the card shows it: the card's content fades in
  // from opacity 0 once the observer reports it, and an image under opacity 0 is not painted.
  test('a first-row card is shown at once; the other card stays hidden until the observer reports', async () => {
    renderCards(
      <>
        <div data-card="first-row">
          <AspectRatioImageCard href="/models/1" alt="First row" image={imageAt(1)} priority />
        </div>
        <div data-card="below">
          <AspectRatioImageCard href="/models/2" alt="Below" image={imageAt(2)} />
        </div>
      </>
    );
    const opacity = (id: string) => {
      const content = document.querySelector(`[data-card="${id}"] [data-card-hover]`);
      return content ? getComputedStyle(content).opacity : null;
    };

    await expect.poll(() => mountedFor('first-row').length, { timeout: 5000 }).toBe(1);
    expect(opacity('first-row')).toBe('1');
    // Same commit, no report yet: the fade still holds the other card.
    expect(opacity('below')).toBe('0');
  });

  test('a card without priority mounts its image once the observer reports it, at default priority', async () => {
    renderCards(
      <div data-card="plain">
        <AspectRatioImageCard href="/models/3" alt="Plain" image={imageAt(3)} />
      </div>
    );
    // The stub must be what gates it, or the absence asserted above proves nothing.
    await vi.waitUntil(() => StubObserver.instances.some((o) => o.targets.size > 0), {
      timeout: 5000,
    });
    expect(mountedFor('plain')).toEqual([]);

    intersectAll();

    await expect
      .poll(() => mountedFor('plain'), { timeout: 5000 })
      .toEqual([{ id: 'plain', loading: null, fetchpriority: null }]);
  });
});

describe('PostsCard priority', () => {
  function post(id: number) {
    return {
      id,
      images: [imageAt(id)],
      imageCount: 1,
      stats: null,
      cosmetic: null,
      user: { id: 2, username: 'poster', image: null, deletedAt: null, cosmetics: [] },
      publishedAt: new Date('2026-01-01T00:00:00Z'),
    };
  }

  test('only the first-row card asks for its image at high priority', async () => {
    renderCards(
      <>
        <div data-card="first-row">
          <PostsCard data={post(11) as never} priority />
        </div>
        <div data-card="below">
          <PostsCard data={post(12) as never} />
        </div>
      </>
    );

    await expect
      .poll(() => [...mountedFor('first-row'), ...mountedFor('below')], { timeout: 5000 })
      .toEqual([
        { id: 'first-row', loading: 'eager', fetchpriority: 'high' },
        { id: 'below', loading: null, fetchpriority: null },
      ]);
  });
});

describe('EdgeMedia priority', () => {
  // ImagesCard and the profile avatar both ask for `loading="lazy"` and rely on this override.
  test('overrides a lazy loading request, and only for the priority image', async () => {
    renderCards(
      <>
        <div data-card="first-row">
          <EdgeMedia
            src={LOADABLE_IMAGE_DATA_URI}
            type={MediaType.image}
            width={450}
            loading="lazy"
            priority
          />
        </div>
        <div data-card="below">
          <EdgeMedia
            src={LOADABLE_IMAGE_DATA_URI}
            type={MediaType.image}
            width={450}
            loading="lazy"
          />
        </div>
      </>
    );

    await expect
      .poll(() => [...mountedFor('first-row'), ...mountedFor('below')], { timeout: 5000 })
      .toEqual([
        { id: 'first-row', loading: 'eager', fetchpriority: 'high' },
        { id: 'below', loading: 'lazy', fetchpriority: null },
      ]);
  });
});

describe('UserAvatarProfilePicture priority', () => {
  // The profile page's own avatar is server-rendered and, on a phone, the page's largest image;
  // lazy, it waits for layout instead of loading as soon as the HTML arrives.
  test('a priority picture loads eagerly at high priority; others stay lazy', async () => {
    renderCards(
      <>
        <div data-card="profile-head" style={{ width: 96, height: 96 }}>
          <UserAvatarProfilePicture
            id={2}
            username="someone"
            image={imageAt(21) as never}
            priority
          />
        </div>
        <div data-card="byline" style={{ width: 96, height: 96 }}>
          <UserAvatarProfilePicture id={3} username="other" image={imageAt(22) as never} />
        </div>
      </>
    );

    await expect
      .poll(() => [...mountedFor('profile-head'), ...mountedFor('byline')], { timeout: 5000 })
      .toEqual([
        { id: 'profile-head', loading: 'eager', fetchpriority: 'high' },
        { id: 'byline', loading: 'lazy', fetchpriority: null },
      ]);
  });
});
