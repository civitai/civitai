import { useRef } from 'react';
import { page } from 'vitest/browser';
import { describe, expect, test, vi } from 'vitest';
import { PHONE_VIEWPORT, renderAtViewport } from '../../../test/geometry-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';
import type * as AdsProvider from '~/components/Ads/AdsProvider';
import type * as AdsUtils from '~/components/Ads/ads.utils';
import type * as BrowsingLevelProvider from '~/components/BrowsingLevel/BrowsingLevelProvider';

vi.mock('~/components/Ads/AdsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof AdsProvider>()),
  useAdsContext: () => ({ adsEnabled: false, useDirectAds: false }),
}));
vi.mock('~/components/BrowsingLevel/BrowsingLevelProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof BrowsingLevelProvider>()),
  useBrowsingLevelDebounced: () => 1,
}));
vi.mock('~/components/Ads/ads.utils', async (importOriginal) => ({
  ...(await importOriginal<typeof AdsUtils>()),
  useCreateAdFeed: () => (args: { data: unknown[] }) =>
    args.data.map((item) => ({ type: 'data' as const, data: item })),
}));
// Covers are a separate read; every song here shows the fallback art.
vi.mock('~/components/MusicPlayer/useMusicPlayerCover', () => ({
  useMusicPlayerCovers: () => new Map(),
  useSongListCovers: () => ({ covers: new Map(), pending: new Set() }),
  useLooseSongCover: () => ({ cover: undefined, loading: false }),
}));
vi.mock('~/components/Music/useSongPlays', () => ({
  useSongListPlays: () => ({ 1: 9700 }),
}));
// The menu's items need the image's own reads; the card's real trigger stands in for the whole menu.
vi.mock('~/components/Music/SongContextMenu', async () => {
  const { ActionIconDotsVertical } = await import(
    '~/components/Cards/components/ActionIconDotsVertical'
  );
  return {
    SongContextMenu: ({
      image: _image,
      leadingMenuItems: _items,
      ...props
    }: Record<string, unknown>) => <ActionIconDotsVertical aria-label="Song options" {...props} />,
  };
});

import { MasonryColumnsVirtual } from '~/components/MasonryColumns/MasonryColumnsVirtual';
import { MasonryContainer } from '~/components/MasonryColumns/MasonryContainer';
import { MasonryProvider } from '~/components/MasonryColumns/MasonryProvider';
import { FeedSongGenresProvider } from '~/components/Music/FeedSongList';
import { SongCard } from '~/components/Music/SongCard';
import {
  MUSIC_FEED_COLUMN_WIDTH,
  SONG_CARD_TEXT_HEIGHT,
  SONG_COVER_RATIO,
} from '~/components/Music/song-card.constants';
import { ScrollAreaContext } from '~/components/ScrollArea/ScrollAreaContext';
import {
  FixedSessionProvider,
  SignedOutSessionProvider,
} from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import type { ImagesInfiniteModel } from '~/server/services/image.service';

/** A song's cover read asks the feature flags whether music is on; no read is answered here. The
 *  byline's avatar reads the session, which the app always has. */
const renderSongs = (ui: React.ReactElement, viewport?: Parameters<typeof renderAtViewport>[1]) =>
  renderAtViewport(
    <ScriptedTrpcNetwork answer={() => undefined}>
      <SignedOutSessionProvider>
        <FeatureFlagsProvider flags={{ music: true } as FeatureAccess}>{ui}</FeatureFlagsProvider>
      </SignedOutSessionProvider>
    </ScriptedTrpcNetwork>,
    viewport
  );

/** The Synthwave genre's mirror tag id; the feed's songs carry it. */
const SYNTHWAVE_TAG = 29;
const song = (id: number, title: string) =>
  ({
    id,
    url: `song-${id}.mp3`,
    type: 'audio',
    metadata: { title, duration: 185 },
    tagIds: [SYNTHWAVE_TAG],
    user: { id: 100 + id, username: `artist${id}` },
    stats: { likeCountAllTime: 3, commentCountAllTime: 1 },
  } as unknown as ImagesInfiniteModel);
const songs = [song(1, 'Midnight Arcade'), song(2, 'Palm Static')];

const title = (name: string) =>
  [...document.querySelectorAll('a')].find((a) => a.textContent === name)!;
/** The card, around the body that holds the title. */
const cardOf = (el: Element) => el.parentElement!.parentElement!;
/** The cover's height and each text row's, from the card. */
const parts = (card: Element) => {
  const [cover, body] = [...card.children];
  return {
    cover: cover.getBoundingClientRect().height,
    rows: [...body.children].map((el) => el.getBoundingClientRect().height),
  };
};

const feedSizing = {
  imageDimensions: () => ({ width: 1000, height: 1000 * SONG_COVER_RATIO }),
  adjustHeight: ({ height }: { height: number }) => height + SONG_CARD_TEXT_HEIGHT,
  itemId: (data: ImagesInfiniteModel) => data.id,
};

// The music feed at phone width: one column, as wide as the page allows.
function PhoneFeed() {
  const scrollRef = useRef<HTMLDivElement>(null);
  return (
    <ScrollAreaContext.Provider value={{ ref: scrollRef as React.RefObject<HTMLDivElement> }}>
      <div ref={scrollRef} style={{ height: PHONE_VIEWPORT.height, overflowY: 'auto' }}>
        <FeedSongGenresProvider genreTagIds={{ Synthwave: SYNTHWAVE_TAG }}>
          <MasonryProvider columnWidth={MUSIC_FEED_COLUMN_WIDTH} px={16}>
            <MasonryColumnsVirtual data={songs} render={SongCard} {...feedSizing} />
          </MasonryProvider>
        </FeedSongGenresProvider>
      </div>
    </ScrollAreaContext.Provider>
  );
}

describe('the Song Card at phone width', () => {
  // The masonry sizes the slot at the column width and draws the card wider (358px), so the slot is
  // shorter than the card's own proportions: the cover gives up the difference, the text none.
  test('in the slot the feed gives it, every text row keeps its height', async () => {
    await renderSongs(<PhoneFeed />, PHONE_VIEWPORT);
    await vi.waitFor(() => expect(title('Palm Static')).toBeTruthy());
    const card = cardOf(title('Palm Static'));
    const { cover, rows } = parts(card);
    const { height } = card.getBoundingClientRect();
    expect(card.getBoundingClientRect().width).toBe(PHONE_VIEWPORT.width - 32);
    expect(card.textContent).toContain('Synthwave');
    // Title 20, creator 24, stats and genre 15.
    expect(rows).toEqual([20, 24, 15]);
    expect(cover).toBe(height - SONG_CARD_TEXT_HEIGHT);
  });
});

test('a hovered title stays plain, as every link in the music feed does', async () => {
  await renderSongs(
    <div style={{ width: MUSIC_FEED_COLUMN_WIDTH }}>
      <SongCard data={songs[0]} height={360} />
    </div>,
    { width: 1440, height: 900 }
  );
  await vi.waitFor(() => expect(title('Midnight Arcade')).toBeTruthy());
  await page.elementLocator(title('Midnight Arcade')).hover();
  expect(getComputedStyle(title('Midnight Arcade')).textDecorationLine).toBe('none');
});

test('a song with no genre and no creator keeps every row and the cover its size', async () => {
  const bare = {
    ...song(3, 'No Name'),
    metadata: { title: 'No Name', duration: 60 },
    user: { id: 103, username: null },
  } as unknown as ImagesInfiniteModel;
  const height = Math.floor(MUSIC_FEED_COLUMN_WIDTH * SONG_COVER_RATIO + SONG_CARD_TEXT_HEIGHT);
  await renderSongs(
    <div style={{ width: MUSIC_FEED_COLUMN_WIDTH }}>
      <SongCard data={bare} height={height} />
    </div>,
    { width: 1440, height: 900 }
  );
  await vi.waitFor(() => expect(title('No Name')).toBeTruthy());
  const card = cardOf(title('No Name'));
  const { cover, rows } = parts(card);
  expect(rows.length).toBe(3);
  expect(cover).toBe(height - SONG_CARD_TEXT_HEIGHT);
});

test('the music feed lays Song Cards six across at 1440 (Pencil `xNZ0Z`)', async () => {
  const many = Array.from({ length: 8 }, (_, i) => song(i + 1, `Song ${i + 1}`));
  function DesktopFeed() {
    const scrollRef = useRef<HTMLDivElement>(null);
    return (
      <ScrollAreaContext.Provider value={{ ref: scrollRef as React.RefObject<HTMLDivElement> }}>
        <div ref={scrollRef} style={{ height: 900, overflowY: 'auto' }}>
          <MasonryProvider columnWidth={MUSIC_FEED_COLUMN_WIDTH}>
            <MasonryContainer columnWidth={MUSIC_FEED_COLUMN_WIDTH}>
              <MasonryColumnsVirtual data={many} render={SongCard} {...feedSizing} />
            </MasonryContainer>
          </MasonryProvider>
        </div>
      </ScrollAreaContext.Provider>
    );
  }
  await renderSongs(<DesktopFeed />, { width: 1440, height: 900 });
  await vi.waitFor(() => expect(title('Song 6')).toBeTruthy());
  const cards = many.slice(0, 6).map((s) => cardOf(title(`Song ${s.id}`)).getBoundingClientRect());
  expect(new Set(cards.map((c) => Math.round(c.top))).size).toBe(1);
  expect(cards.map((c) => c.width)).toEqual(Array(6).fill(MUSIC_FEED_COLUMN_WIDTH));
  const cover = cardOf(title('Song 1')).firstElementChild!.getBoundingClientRect();
  expect(cover.height).toBe(cover.width);
});

test("the menu's ⋯ is small, and the menu and the duration badge sit in the cover's corners", async () => {
  const height = Math.floor(MUSIC_FEED_COLUMN_WIDTH * SONG_COVER_RATIO + SONG_CARD_TEXT_HEIGHT);
  await renderSongs(
    <div style={{ width: MUSIC_FEED_COLUMN_WIDTH }}>
      <SongCard data={songs[0]} height={height} />
    </div>,
    { width: 1440, height: 900 }
  );
  await vi.waitFor(() => expect(title('Midnight Arcade')).toBeTruthy());
  const menu = document.querySelector('button[aria-label="Song options"]')!;
  const badge = [...document.querySelectorAll('span')].find((s) => s.textContent === '3:05')!;
  const cover = cardOf(title('Midnight Arcade')).firstElementChild!.getBoundingClientRect();
  const box = menu.getBoundingClientRect();
  const icon = menu.querySelector('svg')!.getBoundingClientRect();
  expect([box.width, box.height]).toEqual([26, 26]);
  expect([icon.width, icon.height]).toEqual([16, 16]);
  // The cover's overlays sit 8px into its corners, as a feed card's badges do.
  const badgeBox = badge.getBoundingClientRect();
  expect(cover.right - box.right).toBe(8);
  expect(cover.right - badgeBox.right).toBe(8);
  expect(cover.bottom - badgeBox.bottom).toBe(8);
  expect(box.top - cover.top).toBe(8);
});

test('a song with no cover shows the gradient tile, not a flat grey one', async () => {
  const height = Math.floor(MUSIC_FEED_COLUMN_WIDTH * SONG_COVER_RATIO + SONG_CARD_TEXT_HEIGHT);
  await renderSongs(
    <div style={{ width: MUSIC_FEED_COLUMN_WIDTH }}>
      <SongCard data={songs[1]} height={height} />
    </div>,
    { width: 1440, height: 900 }
  );
  await vi.waitFor(() => expect(title('Palm Static')).toBeTruthy());
  const tile = document.querySelector('[data-testid="music-cover-placeholder"]')!.parentElement!;
  expect(getComputedStyle(tile).backgroundImage).toContain('linear-gradient');
});

test('the text sits on the card surface, padded 12px under the cover', async () => {
  const height = Math.floor(MUSIC_FEED_COLUMN_WIDTH * SONG_COVER_RATIO + SONG_CARD_TEXT_HEIGHT);
  await renderSongs(
    <div style={{ width: MUSIC_FEED_COLUMN_WIDTH }}>
      <SongCard data={songs[0]} height={height} />
    </div>,
    { width: 1440, height: 900 }
  );
  await vi.waitFor(() => expect(title('Midnight Arcade')).toBeTruthy());
  const card = cardOf(title('Midnight Arcade'));
  const surface = getComputedStyle(card).backgroundColor;
  expect(surface).not.toBe('rgba(0, 0, 0, 0)');
  const body = card.children[1].getBoundingClientRect();
  const first = title('Midnight Arcade').getBoundingClientRect();
  expect(first.top - body.top).toBe(12);
  expect(first.left - card.getBoundingClientRect().left).toBe(12);
});

describe('a song whose scan failed', () => {
  const OWNER = 101;
  const failed = {
    ...song(1, 'Midnight Arcade'),
    ingestion: 'Error',
    nsfwLevel: 0,
    postId: 77,
    scanFailure: 'permanent',
  } as unknown as ImagesInfiniteModel;
  const scanFailedChip = () =>
    [...document.querySelectorAll('button')].find((b) => b.textContent === 'Scan failed');
  const renderFor = (viewerId: number) =>
    renderSongs(
      <FixedSessionProvider user={{ id: viewerId }}>
        <div style={{ width: 320 }}>
          <SongCard data={failed} height={420} />
        </div>
      </FixedSessionProvider>
    );

  test('tells its owner, with a way to find out what happened', async () => {
    await renderFor(OWNER);
    await vi.waitFor(() => expect(scanFailedChip()).toBeDefined());
    // Anchored to the top, so the play button and the duration along the bottom stay clear.
    const notice = scanFailedChip()!.getBoundingClientRect();
    const play = document
      .querySelector('button[aria-label="Play Midnight Arcade"]')!
      .getBoundingClientRect();
    const duration = [...document.querySelectorAll('span')]
      .find((el) => el.textContent === '3:05')!
      .getBoundingClientRect();
    expect(notice.bottom).toBeLessThanOrEqual(play.top);
    expect(notice.bottom).toBeLessThanOrEqual(duration.top);
  });

  test('says nothing to anyone else', async () => {
    await renderFor(OWNER + 1);
    await vi.waitFor(() => expect(title('Midnight Arcade')).toBeTruthy());
    expect(document.body.textContent).not.toContain('Scan failed');
    expect(scanFailedChip()).toBeUndefined();
  });
});
