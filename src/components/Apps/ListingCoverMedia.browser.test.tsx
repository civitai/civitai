// The app's real stylesheet cascade (as `_app.tsx` loads it): Mantine's responsive style props
// (the app page cover's `h={{ base, sm }}`) compile to `calc(… * var(--mantine-scale))`, which is
// only defined by these sheets — without them the cover box measures 0px tall and never plays.
import '~/styles/globals.css';
import '@mantine/core/styles.layer.css';
import { Card } from '@mantine/core';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import type * as MantineHooks from '@mantine/hooks';
import { LOADABLE_IMAGE_DATA_URI, renderWithProviders } from '../../../test/component-setup';

/**
 * A listing's VIDEO cover on the store card and the app page.
 *
 *   - store card: the still IMAGE, with no `<video>` mounted, until the card is first hovered or
 *     focused; then the video mounts and plays (muted), and stays mounted (paused) afterwards;
 *   - either surface: a viewer with "autoplay" turned off, or `prefers-reduced-motion`, gets the
 *     still IMAGE and no `<video>` at all — not a paused video, not one that plays on hover.
 *
 * Driven through the REAL `ListingCover` (the card's cover), the REAL `useCoverEngagement` (the
 * card's hover/focus state, spread on the card root exactly as `AppListingCard` does) and the
 * REAL `EdgeVideo`. The viewer's autoplay setting comes through the real settings store; only
 * `prefers-reduced-motion` (a browser media query) is stubbed, and `play`/`pause` are spied
 * because the fixture URL serves no video.
 */

const mocks = vi.hoisted(() => ({ reduceMotion: false, autoplayGifs: true }));

vi.mock('@mantine/hooks', async (importOriginal) => {
  const actual = await importOriginal<typeof MantineHooks>();
  return { ...actual, useReducedMotion: () => mocks.reduceMotion };
});

import { ListingCover } from '~/components/Apps/AppListingCard';
import { HeroCover } from '~/components/Apps/AppListingDetailBody';
import {
  Context as BrowserSettingsContext,
  createContentSettingsStore,
} from '~/providers/BrowserSettingsProvider';
import { ListingCoverVideo, useCoverEngagement } from '~/components/Apps/ListingCoverMedia';

const VIDEO_URL = 'https://media.test/cover-loop-z1/transcode=true,width=1200/cover-loop-z1.mp4';
let posterUrl = '';

/** A blob: URL, so the poster really loads (an unloadable still would fall back to the glyph). */
async function loadablePoster() {
  const blob = await (await fetch(LOADABLE_IMAGE_DATA_URI)).blob();
  return URL.createObjectURL(blob);
}

/** The viewer's real settings store, with their "autoplay animated media" choice. */
function ViewerSettings({ children }: { children: React.ReactNode }) {
  const [store] = useState(() =>
    createContentSettingsStore({
      showNsfw: false,
      blurNsfw: true,
      browsingLevel: 1,
      disableHidden: false,
      allowAds: false,
      showEventCosmetics: false,
      autoplayGifs: mocks.autoplayGifs,
    } as Parameters<typeof createContentSettingsStore>[0])
  );
  return (
    <BrowserSettingsContext.Provider value={store}>{children}</BrowserSettingsContext.Provider>
  );
}

function StoreCard({ coverVideoUrl }: { coverVideoUrl: string | null }) {
  return (
    <ViewerSettings>
      <EngagedCard coverVideoUrl={coverVideoUrl} />
    </ViewerSettings>
  );
}

function EngagedCard({ coverVideoUrl }: { coverVideoUrl: string | null }) {
  const { engaged, handlers } = useCoverEngagement();
  return (
    <Card data-testid="card" w={400} {...handlers}>
      <ListingCover
        coverUrl={posterUrl}
        coverVideoUrl={coverVideoUrl}
        active={engaged}
        category={null}
        name="Loop Demo"
        slug="loop-demo"
      />
      <button type="button" data-testid="card-open">
        Open
      </button>
      <button type="button" data-testid="card-menu">
        ⋮
      </button>
    </Card>
  );
}

/**
 * The pointer is parked on a strip ABOVE the card before the card mounts. Component files share
 * one browser page, so the pointer can be left wherever another file last hovered; a card
 * mounted under it would get a `mouseenter` (and arm itself) without this test ever hovering it.
 */
function Parked({ coverVideoUrl, show }: { coverVideoUrl: string | null; show: boolean }) {
  return (
    <div>
      <div data-testid="park" style={{ height: 80 }}>
        park
      </div>
      {show && <StoreCard coverVideoUrl={coverVideoUrl} />}
    </div>
  );
}

async function renderStoreCard(coverVideoUrl: string | null) {
  const screen = await renderWithProviders(<Parked coverVideoUrl={coverVideoUrl} show={false} />);
  await userEvent.hover(document.querySelector('[data-testid="park"]')!);
  await screen.rerender(<Parked coverVideoUrl={coverVideoUrl} show />);
}

let play: ReturnType<typeof vi.spyOn>;
let pause: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  mocks.reduceMotion = false;
  mocks.autoplayGifs = true;
  posterUrl = await loadablePoster();
  play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
  pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  URL.revokeObjectURL(posterUrl);
});

const video = () =>
  document.querySelector<HTMLVideoElement>('[data-testid="apps-listing-cover-video"]');

describe('store card — a still until hovered or focused', () => {
  test('an un-engaged card shows the still IMAGE and mounts no <video> (nothing to download)', async () => {
    await renderStoreCard(VIDEO_URL);
    await expect.poll(() => document.querySelector('img')).not.toBeNull();
    expect(document.querySelector('img')!.getAttribute('src')).toBe(posterUrl);
    // Give any effect a chance to (wrongly) mount or start a video.
    await new Promise((r) => setTimeout(r, 150));
    expect(document.querySelector('video')).toBeNull();
    expect(play).not.toHaveBeenCalled();
  });

  test('the first hover mounts the video (still as poster) and plays it; it stays mounted, paused, after', async () => {
    await renderStoreCard(VIDEO_URL);
    await expect.poll(() => document.querySelector('img')).not.toBeNull();
    expect(video()).toBeNull();
    await userEvent.hover(document.querySelector('[data-testid="card"]')!);
    await expect.poll(() => video()).not.toBeNull();
    expect(video()!.getAttribute('poster')).toBe(posterUrl);
    expect(video()!.muted).toBe(true);
    expect(video()!.querySelector('source')?.getAttribute('src')).toBe(VIDEO_URL);
    await expect.poll(() => play.mock.calls.length).toBeGreaterThan(0);
    pause.mockClear();
    await userEvent.unhover(document.querySelector('[data-testid="card"]')!);
    await expect.poll(() => pause.mock.calls.length).toBeGreaterThan(0);
    // Kept mounted, so a re-hover is instant.
    expect(video()).not.toBeNull();
  });

  test('keyboard focus mounts and plays it, and it stays playing while focus moves inside', async () => {
    await renderStoreCard(VIDEO_URL);
    await expect.poll(() => document.querySelector('img')).not.toBeNull();
    expect(video()).toBeNull();
    document.querySelector<HTMLButtonElement>('[data-testid="card-open"]')!.focus();
    await expect.poll(() => video()).not.toBeNull();
    await expect.poll(() => play.mock.calls.length).toBeGreaterThan(0);
    pause.mockClear();
    document.querySelector<HTMLButtonElement>('[data-testid="card-menu"]')!.focus();
    await new Promise((r) => setTimeout(r, 150));
    expect(pause).not.toHaveBeenCalled();
  });

  test('an image cover renders as an image, never a video', async () => {
    await renderStoreCard(null);
    await expect.poll(() => document.querySelector('img')).not.toBeNull();
    expect(document.querySelector('img')!.getAttribute('src')).toBe(posterUrl);
    expect(document.querySelector('video')).toBeNull();
  });
});

describe('motion preferences — the still image, and no <video> at all', () => {
  test('prefers-reduced-motion: no video, even on hover', async () => {
    mocks.reduceMotion = true;
    await renderStoreCard(VIDEO_URL);
    await expect.poll(() => document.querySelector('img')).not.toBeNull();
    expect(document.querySelector('img')!.getAttribute('src')).toBe(posterUrl);
    await userEvent.hover(document.querySelector('[data-testid="card"]')!);
    await new Promise((r) => setTimeout(r, 150));
    expect(document.querySelector('video')).toBeNull();
    expect(play).not.toHaveBeenCalled();
  });

  test('autoplay turned off: no video, even on hover', async () => {
    mocks.autoplayGifs = false;
    await renderStoreCard(VIDEO_URL);
    await expect.poll(() => document.querySelector('img')).not.toBeNull();
    await userEvent.hover(document.querySelector('[data-testid="card"]')!);
    await new Promise((r) => setTimeout(r, 150));
    expect(document.querySelector('video')).toBeNull();
    expect(play).not.toHaveBeenCalled();
  });
});

/**
 * The app page's own cover (`HeroCover`, rendered by `AppListingDetailBody`), not the video
 * primitive: it is armed from the start, so motion preferences are its ONLY gate.
 */
describe('app page cover — the same motion preferences, and a video only when allowed', () => {
  async function renderHero() {
    await renderWithProviders(
      <ViewerSettings>
        <div style={{ width: 600 }}>
          <HeroCover
            coverUrl={posterUrl}
            coverVideoUrl={VIDEO_URL}
            category={null}
            name="Loop Demo"
            slug="loop-demo"
          />
        </div>
      </ViewerSettings>
    );
  }
  const heroVideo = () => document.querySelector('[data-testid="apps-listing-hero-cover-video"]');

  test('control: motion allowed, the page mounts and plays the video with no interaction', async () => {
    await renderHero();
    await expect.poll(() => heroVideo()).not.toBeNull();
    await expect.poll(() => play.mock.calls.length).toBeGreaterThan(0);
  });

  test('autoplay turned off: the still image, and no <video>', async () => {
    mocks.autoplayGifs = false;
    await renderHero();
    await expect.poll(() => document.querySelector('img')).not.toBeNull();
    expect(document.querySelector('img')!.getAttribute('src')).toBe(posterUrl);
    await new Promise((r) => setTimeout(r, 150));
    expect(document.querySelector('video')).toBeNull();
    expect(play).not.toHaveBeenCalled();
  });

  test('prefers-reduced-motion: the still image, and no <video>', async () => {
    mocks.reduceMotion = true;
    await renderHero();
    await expect.poll(() => document.querySelector('img')).not.toBeNull();
    await new Promise((r) => setTimeout(r, 150));
    expect(document.querySelector('video')).toBeNull();
    expect(play).not.toHaveBeenCalled();
  });
});

describe('app page — loops without any interaction', () => {
  test('an active cover video plays on its own', async () => {
    renderWithProviders(
      <div style={{ position: 'relative', width: 600, height: 300 }}>
        <ListingCoverVideo videoUrl={VIDEO_URL} posterUrl={posterUrl} active testId="hero" />
      </div>
    );
    await expect.poll(() => document.querySelector('[data-testid="hero"]')).not.toBeNull();
    const hero = document.querySelector<HTMLVideoElement>('[data-testid="hero"]')!;
    expect(hero.loop).toBe(true);
    expect(hero.muted).toBe(true);
    await expect.poll(() => play.mock.calls.length).toBeGreaterThan(0);
  });
});
