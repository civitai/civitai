import { beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { useMusicPlayerStore } from '~/store/music-player.store';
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
import { BrowsingLevelProvider } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { NsfwLevel } from '~/server/common/enums';
import type { EmbedImage } from '~/components/CivitaiEmbed/CivitaiEmbedProvider';

// Everything is real: the viewer's settings and flags come in through their own providers.
const settings = { browsingLevel: 1, blurNsfw: false, autoplayGifs: false };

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

const { ImagesProvider } = await import('~/components/Image/Providers/ImagesProvider');
const { EntityCard, FullWidthMedia, MaturePlaceholder } = await import(
  '~/components/CivitaiEmbed/CivitaiEmbedBlock'
);

const song = {
  id: 20,
  type: 'audio',
  url: '00000002-0000-4000-8000-000000000000',
  name: 'track',
  nsfwLevel: NsfwLevel.R,
  metadata: { title: 'Night Drive', duration: 95 },
  user: { id: 1, username: 'singer' },
  tagIds: [],
} as unknown as EmbedImage;

// One id per display: ImageGuard2 remembers a shown image across renders.
const fullSong = { ...song, id: 21 } as EmbedImage;

const displays = [
  ['card', song, <EntityCard key="c" item={{ type: 'image', id: song.id }} data={song} />],
  [
    'full width',
    fullSong,
    <FullWidthMedia key="f" item={{ type: 'image', id: fullSong.id }} data={fullSong} />,
  ],
] as const;

beforeEach(() => {
  Object.assign(settings, { browsingLevel: NsfwLevel.PG | NsfwLevel.R, blurNsfw: false });
  useMusicPlayerStore.setState({ current: null, playing: false });
});

const render = (ui: React.ReactElement) =>
  renderViewer(<BrowsingLevelProvider>{ui}</BrowsingLevelProvider>);

const playButton = () => page.getByRole('button', { name: 'Play Night Drive' });

describe.each(displays)('a song embed, %s', (_, data, ui) => {
  test('plays in place, with no other song of the article up next', async () => {
    const neighbour = { ...data, id: data.id + 10 };
    render(<ImagesProvider images={[data, neighbour]}>{ui}</ImagesProvider>);

    // Hidden until hover on a mouse, so the click is forced past the zero opacity.
    await userEvent.click(playButton(), { force: true });

    const player = useMusicPlayerStore.getState();
    expect(player.current?.id).toBe(data.id);
    expect(player.playing).toBe(true);
    expect(player.listName).toBe('Article');
    expect(player.list).toEqual([]);
  });

  test('blurred, it has no play button until it is shown', async () => {
    settings.blurNsfw = true;
    render(ui);
    const show = page.getByRole('button', { name: 'Show', exact: true });
    await expect.element(show).toBeInTheDocument();
    expect(playButton().elements()).toHaveLength(0);

    // The overlay's styles are not loaded here, so a pointer click cannot reach the button.
    (show.element() as HTMLElement).click();

    await expect.element(playButton()).toBeInTheDocument();
  });

  test('keeps the link to the song page', async () => {
    render(ui);

    await expect
      .element(page.getByRole('link', { name: 'Open Night Drive' }))
      .toHaveAttribute('href', `/images/${data.id}`);
  });
});

test('a song above the viewer level has nothing to play until it is shown', async () => {
  settings.browsingLevel = NsfwLevel.PG;
  const data = { ...song, id: 40 };
  render(<MaturePlaceholder item={{ type: 'image', id: data.id }} data={data} />);
  await expect.element(page.getByTestId('civitai-embed-mature')).toBeInTheDocument();
  const show = page.getByRole('button', { name: 'Show', exact: true });
  await expect.element(show).toBeInTheDocument();
  expect(playButton().elements()).toHaveLength(0);

  await userEvent.click(show);

  // The revealed card still blurs it by the viewer's own setting, so it takes its own Show.
  const uncover = page.getByRole('button', { name: 'Show', exact: true });
  await expect.element(page.getByRole('button', { name: 'Show content' })).toBeInTheDocument();
  expect(playButton().elements()).toHaveLength(0);

  // The overlay's styles are not loaded here, so a pointer click cannot reach the button.
  (uncover.element() as HTMLElement).click();

  await expect.element(playButton()).toBeInTheDocument();
});
