import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';
import { useState } from 'react';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import {
  Context as BrowserSettingsContext,
  createContentSettingsStore,
} from '~/providers/BrowserSettingsProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { IntersectionObserverProvider } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { BrowsingLevelProvider } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { NsfwLevel } from '~/server/common/enums';
import type { EmbedImage } from '~/components/CivitaiEmbed/CivitaiEmbedProvider';

// Everything is real: the viewer's settings and flags come in through their own providers.
const settings = { browsingLevel: 1, blurNsfw: false, autoplayGifs: true };

function ViewerSettings({ children }: { children: React.ReactNode }) {
  const [store] = useState(() =>
    createContentSettingsStore({
      showNsfw: true,
      disableHidden: false,
      allowAds: false,
      showEventCosmetics: false,
      ...settings,
    } as Parameters<typeof createContentSettingsStore>[0])
  );
  return (
    <BrowserSettingsContext.Provider value={store}>{children}</BrowserSettingsContext.Provider>
  );
}

function renderViewer(ui: React.ReactElement) {
  return renderWithProviders(
    // Unscripted, so the per-user flag overlay never arrives and the flags below stand.
    <ScriptedTrpcNetwork answer={() => undefined}>
      <FeatureFlagsProvider flags={{ canViewNsfw: true } as FeatureAccess}>
        <ViewerSettings>{ui}</ViewerSettings>
      </FeatureFlagsProvider>
    </ScriptedTrpcNetwork>,
    { user: { id: 9 } }
  );
}

const { FullWidthMedia } = await import('~/components/CivitaiEmbed/CivitaiEmbedBlock');
const { AspectRatioImageCard } = await import('~/components/CardTemplates/AspectRatioImageCard');

const video = {
  id: 10,
  type: 'video',
  url: '00000001-0000-4000-8000-000000000000',
  name: 'clip',
  nsfwLevel: NsfwLevel.R,
  hash: 'U00000fQfQfQfQfQfQfQfQfQfQfQ',
  width: 800,
  height: 600,
  // Under the 30s limit, so a card previews it on its own with Autoplay on.
  metadata: { duration: 10 },
  user: { id: 1 },
} as unknown as EmbedImage;

const other = { ...video, id: 11, name: 'other clip' } as EmbedImage;

const cardOf = (image: EmbedImage) => (
  <div key={image.id} data-testid={`card-${image.id}`} style={{ width: 300 }}>
    <AspectRatioImageCard
      image={image}
      routedDialog={{ name: 'imageDetail', state: { imageId: image.id } }}
      playInPlace
    />
  </div>
);

function renderCard(...extra: React.ReactNode[]) {
  return renderViewer(
    <BrowsingLevelProvider>
      <IntersectionObserverProvider>
        {cardOf(video)}
        {extra}
      </IntersectionObserverProvider>
    </BrowsingLevelProvider>
  );
}

const videoIn = (testId: string) =>
  document.querySelector(`[data-testid="${testId}"] video`) as HTMLVideoElement | null;
const playsOf = (element: HTMLVideoElement) =>
  play.mock.contexts.filter((context: unknown) => context === element).length;

const videoElement = async () => {
  await vi.waitFor(() => expect(document.querySelector('video')).toBeTruthy());
  return document.querySelector('video')!;
};

// play() and pause() drive a real paused flag, so a click reads the state the last call left.
const playing = new WeakSet<HTMLMediaElement>();
let play: ReturnType<typeof vi.spyOn>;
let pause: ReturnType<typeof vi.spyOn>;
let paused: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  Object.assign(settings, {
    browsingLevel: NsfwLevel.PG | NsfwLevel.R,
    blurNsfw: false,
    autoplayGifs: true,
  });
  play = vi
    .spyOn(HTMLMediaElement.prototype, 'play')
    .mockImplementation(function (this: HTMLMediaElement) {
      playing.add(this);
      return Promise.resolve();
    });
  pause = vi
    .spyOn(HTMLMediaElement.prototype, 'pause')
    .mockImplementation(function (this: HTMLMediaElement) {
      playing.delete(this);
    });
  paused = vi
    .spyOn(HTMLMediaElement.prototype, 'paused', 'get')
    .mockImplementation(function (this: HTMLMediaElement) {
      return !playing.has(this);
    });
});

afterEach(() => {
  play.mockRestore();
  pause.mockRestore();
  paused.mockRestore();
  localStorage.removeItem('global-volume');
});

describe('a full-width video embed', () => {
  test('does not autoplay, and starts unmuted', async () => {
    // A card in the same render autoplays its preview: once that play is seen, autoplay has had its chance.
    renderCard(
      <div key="full" data-testid="full">
        <FullWidthMedia item={{ type: 'image', id: other.id }} data={other} />
      </div>
    );
    await vi.waitFor(() => expect(videoIn('full')).toBeTruthy());
    const full = videoIn('full')!;
    await vi.waitFor(() => expect(playsOf(videoIn('card-10')!)).toBeGreaterThan(0));

    expect(playsOf(full)).toBe(0);
    expect(full.muted).toBe(false);
    expect(full.autoplay).toBe(false);
  });
});

describe('a card video embed', () => {
  test('its silent preview autoplays as in a feed', async () => {
    renderCard();
    const element = await videoElement();

    await vi.waitFor(() => expect(play).toHaveBeenCalled());
    expect(element.muted).toBe(true);
  });

  test("mounting a silent preview does not save zero as the viewer's volume", async () => {
    renderCard();
    await videoElement();

    // A saved 0 reads as "muted" to every player on the page, so a full-width embed beside it started silent.
    expect(localStorage.getItem('global-volume')).not.toBe('0');
  });

  test('a click on the silent preview turns its sound on at the saved volume', async () => {
    localStorage.setItem('global-volume', '0.3');
    renderCard();
    const element = await videoElement();
    await vi.waitFor(() => expect(play).toHaveBeenCalled());

    expect(element.closest('a')).toBeNull();
    await userEvent.click(element);

    expect(element.muted).toBe(false);
    expect(element.volume).toBeCloseTo(0.3);
    expect(element.paused).toBe(false);
  });

  test('with Autoplay off, a click starts it with sound and a second click pauses it', async () => {
    settings.autoplayGifs = false;
    renderCard();
    const element = await videoElement();
    expect(play).not.toHaveBeenCalled();

    await userEvent.click(element);
    expect(play).toHaveBeenCalledTimes(1);
    expect(element.muted).toBe(false);

    await userEvent.click(element);
    expect(pause).toHaveBeenCalled();
    expect(element.paused).toBe(true);
  });

  test('the viewer still opens from its corner link', async () => {
    renderCard();

    await expect
      .element(page.getByRole('link', { name: 'Open in viewer' }))
      .toHaveAttribute('href', '/images/10');
  });

  test('once tapped, scrolling away and back does not restart it', async () => {
    // Side by side, so both leave view together. The second is never tapped: its preview
    // restarting proves the round trip was seen.
    renderViewer(
      <BrowsingLevelProvider>
        <IntersectionObserverProvider>
          <div style={{ display: 'flex' }}>
            {cardOf(video)}
            {cardOf(other)}
          </div>
          <div style={{ height: '200vh' }} />
        </IntersectionObserverProvider>
      </BrowsingLevelProvider>
    );
    await vi.waitFor(() => expect(videoIn('card-11')).toBeTruthy());
    const tapped = videoIn('card-10')!;
    const control = videoIn('card-11')!;
    await vi.waitFor(() => expect(playsOf(control)).toBeGreaterThan(0));

    await userEvent.click(tapped);
    await userEvent.click(tapped);
    expect(tapped.paused).toBe(true);
    const tappedPlays = playsOf(tapped);
    const controlPlays = playsOf(control);

    // A sliver stays on screen: below the player's in-view threshold, but the card stays mounted.
    const box = tapped.getBoundingClientRect();
    window.scrollTo(0, box.bottom + window.scrollY - box.height * 0.1);
    await vi.waitFor(() => expect(control.paused).toBe(true));
    window.scrollTo(0, 0);
    await vi.waitFor(() => expect(playsOf(control)).toBeGreaterThan(controlPlays));
    // Each video has its own observer, and their callbacks land in no set order.
    await new Promise((resolve) => setTimeout(resolve, 250));

    expect(videoIn('card-10')).toBe(tapped);
    expect(playsOf(tapped)).toBe(tappedPlays);
    expect(tapped.paused).toBe(true);
  });

  test('above the viewer level it has no player and keeps its link', async () => {
    settings.browsingLevel = NsfwLevel.PG;
    renderCard();

    await expect.element(page.getByRole('link', { name: 'clip' })).toBeInTheDocument();
    expect(document.querySelector('video')).toBeNull();
    expect(page.getByRole('link', { name: 'Open in viewer' }).elements()).toHaveLength(0);
  });

  test('blurred inside the viewer level, it has no player and keeps its link', async () => {
    settings.blurNsfw = true;
    renderCard();

    await expect.element(page.getByRole('link', { name: 'clip' })).toBeInTheDocument();
    expect(document.querySelector('video')).toBeNull();
    expect(page.getByRole('link', { name: 'Open in viewer' }).elements()).toHaveLength(0);
  });
});
