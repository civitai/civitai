import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../../test/component-setup';
import type * as FeatureFlagsModule from '~/providers/FeatureFlagsProvider';
import type * as BrowserSettingsModule from '~/providers/BrowserSettingsProvider';
import type * as RoutedDialogLinkModule from '~/components/Dialog/RoutedDialogLink';
import type * as ImagesProviderModule from '~/components/Image/Providers/ImagesProvider';
import { IntersectionObserverProvider } from "~/components/IntersectionObserver/IntersectionObserverProvider";
import { BrowsingLevelProvider } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { NsfwLevel } from '~/server/common/enums';
import type { EmbedImage } from '~/components/CivitaiEmbed/CivitaiEmbedProvider';

// The real ImageGuard2 and the real video player; only settings and the dialog link are stand-ins.
const settings = vi.hoisted(() => ({ browsingLevel: 1, blurNsfw: false }));

vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsModule>()),
  useFeatureFlags: () => ({ canViewNsfw: true }),
}));
vi.mock('~/providers/BrowserSettingsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof BrowserSettingsModule>()),
  useBrowsingSettings: (selector: (s: unknown) => unknown) =>
    selector({
      showNsfw: true,
      browsingLevel: settings.browsingLevel,
      blurNsfw: settings.blurNsfw,
      autoplayGifs: true,
    }),
}));
vi.mock('~/components/Image/Providers/ImagesProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof ImagesProviderModule>()),
  useImagesContext: () => ({ getImages: () => [] }),
}));
vi.mock('~/components/Dialog/RoutedDialogLink', async (importOriginal) => ({
  ...(await importOriginal<typeof RoutedDialogLinkModule>()),
  RoutedDialogLink: ({
    children,
    className,
    'aria-label': ariaLabel,
  }: {
    children: React.ReactNode;
    className?: string;
    'aria-label'?: string;
  }) => (
    <a href="#" className={className} aria-label={ariaLabel}>
      {children}
    </a>
  ),
}));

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

const routedDialog = { name: 'imageDetail' as const, state: { imageId: video.id } };

function renderCard() {
  return renderWithProviders(
    <BrowsingLevelProvider>
      <IntersectionObserverProvider>
        <div style={{ width: 300 }}>
          <AspectRatioImageCard image={video} routedDialog={routedDialog} playInPlace />
        </div>
      </IntersectionObserverProvider>
    </BrowsingLevelProvider>,
    { user: { id: 9 } }
  );
}

function renderFull() {
  return renderWithProviders(
    <BrowsingLevelProvider>
      <FullWidthMedia item={{ type: 'image', id: video.id }} data={video} />
    </BrowsingLevelProvider>,
    { user: { id: 9 } }
  );
}

const videoElement = async () => {
  await vi.waitFor(() => expect(document.querySelector('video')).toBeTruthy());
  return document.querySelector('video')!;
};

let play: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  Object.assign(settings, { browsingLevel: NsfwLevel.PG | NsfwLevel.R, blurNsfw: false });
  play = vi
    .spyOn(HTMLMediaElement.prototype, 'play')
    .mockImplementation(function (this: HTMLMediaElement) {
      // Mark it playing so the next click reads as a pause.
      Object.defineProperty(this, 'paused', { value: false, configurable: true });
      return Promise.resolve();
    });
});

afterEach(() => play.mockRestore());

describe('a full-width video embed', () => {
  test('waits for a click, then plays with sound', async () => {
    renderFull();
    const element = await videoElement();

    expect(element.muted).toBe(false);
    expect(element.autoplay).toBe(false);
    // The card below autoplays its preview in this same harness, so a call would be seen here.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(play).not.toHaveBeenCalled();
  });
});

describe('a card video embed', () => {
  test('its silent preview autoplays as in a feed', async () => {
    renderCard();
    const element = await videoElement();

    await vi.waitFor(() => expect(play).toHaveBeenCalled());
    expect(element.muted).toBe(true);
  });

  test('a click plays it in place with sound instead of opening the viewer', async () => {
    renderCard();
    const element = await videoElement();
    await vi.waitFor(() => expect(play).toHaveBeenCalled());

    expect(element.closest('a')).toBeNull();
    await userEvent.click(element);

    expect(element.muted).toBe(false);
    expect(element.volume).toBeGreaterThan(0);
  });

  test('the viewer still opens from its corner link', async () => {
    renderCard();

    await expect.element(page.getByRole('link', { name: 'Open in viewer' })).toBeInTheDocument();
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
