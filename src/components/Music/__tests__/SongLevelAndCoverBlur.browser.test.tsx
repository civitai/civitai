import '@mantine/core/styles.layer.css';
import '~/styles/globals.css';
import { afterEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { BrowsingModeOverrideCtx } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { SongListProviders } from '~/components/Music/FeedSongList';
import { HiddenPreferencesProvider } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import { MasonryProvider } from '~/components/MasonryColumns/MasonryProvider';
import { RisingSection } from '~/components/Music/MusicLandingSections';
import type { ConnectProps } from '~/components/ImageGuard/ImageGuard2';
import { ImageGuard2 } from '~/components/ImageGuard/ImageGuard2';
import { SongCard } from '~/components/Music/SongCard';
import { SongDetailStage } from '~/components/Music/SongDetail/SongDetailStage';
import { SongRow } from '~/components/Music/SongRow';
import { NsfwLevel } from '~/server/common/enums';
import type { ImagesInfiniteModel } from '~/server/services/image.service';
import {
  allBrowsingLevelsFlag,
  nsfwBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';
import { imageStore } from '~/store/image.store';
import { recordImageLoadErrors } from '../../../../test/image-load-errors';
import { installTrpcWire, renderWithTrpcWire } from '../../../../test/trpcWireHarness';

// Nothing serves an image in the test browser, so a rendered cover fails to load and its failed
// request is the trace that it rendered.
const coverUrl = (songId: number) => `a1b2c3d4-0000-4000-8000-${String(songId).padStart(12, '0')}`;
const failedSrcs = recordImageLoadErrors();
const coverRequested = (songId: number) => failedSrcs.some((src) => src.includes(coverUrl(songId)));

const NOTHING_HIDDEN = {
  hiddenImages: [],
  hiddenModels: [],
  hiddenModel3Ds: [],
  hiddenUsers: [],
  hiddenTags: [],
  blockedUsers: [],
  blockedByUsers: [],
};

const OWNER_ID = 107;
// Ids per test: the image store and the guard's reveal store outlive a test.
let nextId = 7000;

let wire: ReturnType<typeof installTrpcWire>;
afterEach(() => wire.restore());

const moderator = { id: 1, username: 'mod', isModerator: true };
const owner = { id: OWNER_ID, username: 'artist' };
const member = { id: 9, username: 'member' };

const surfaces: [string, (song: ImagesInfiniteModel) => React.ReactElement][] = [
  [
    'a Song Card',
    (song) => (
      <div style={{ width: 240 }}>
        <SongCard data={song} height={340} />
      </div>
    ),
  ],
  ['a Song Row', (song) => <SongRow data={song} index={0} />],
  [
    'a Rising tile',
    () => (
      <MasonryProvider columnWidth={320} maxColumnCount={7}>
        <RisingSection />
      </MasonryProvider>
    ),
  ],
];

async function renderSong(
  surface: (song: ImagesInfiniteModel) => React.ReactElement,
  {
    viewer,
    songLevel = NsfwLevel.PG,
    coverLevel = NsfwLevel.PG,
    blur = true,
  }: {
    viewer: { id: number; username: string };
    songLevel?: NsfwLevel;
    coverLevel?: NsfwLevel;
    blur?: boolean;
  }
) {
  const id = nextId++;
  const song = {
    id,
    url: 'song.mp3',
    type: 'audio',
    nsfwLevel: songLevel,
    metadata: { title: 'Midnight Arcade', duration: 185 },
    tagIds: [],
    user: { id: OWNER_ID, username: 'artist' },
    stats: {},
  } as unknown as ImagesInfiniteModel;
  wire = installTrpcWire({
    'image.getRisingSongs': () => [id],
    'image.getInfinite': () => ({ items: [song] }),
    'image.getSongCovers': () => [
      { songId: id, id: id + 1000, url: coverUrl(id), hash: null, nsfwLevel: coverLevel },
    ],
    'image.getSongPlays': () => ({}),
    'hiddenPreferences.getHidden': () => NOTHING_HIDDEN,
    'image.getSongLyrics': () => null,
    'image.updateImageNsfwLevel': () => ({ applied: true }),
  });
  // Wide enough for the Rising mosaic; a phone gets Song Cards instead.
  await page.viewport(1440, 900);
  await renderWithTrpcWire(
    <BrowsingModeOverrideCtx.Provider
      value={{
        userBrowsingLevel: allBrowsingLevelsFlag,
        blurLevels: blur ? nsfwBrowsingLevelsFlag : 0,
      }}
    >
      <HiddenPreferencesProvider>
        <SongListProviders name="All music" songs={[song]}>
          {surface(song)}
        </SongListProviders>
      </HiddenPreferencesProvider>
    </BrowsingModeOverrideCtx.Provider>,
    { viewer, flags: {} }
  );
  return { id };
}

const songBadge = () => page.getByRole('button', { name: /^Set song rating/ });
const playButton = () => page.getByRole('button', { name: 'Play Midnight Arcade' });
const showCover = () => page.getByRole('button', { name: 'Show cover' });

// The rules: docs/features/music.md, "Song Cards, Song Rows and the Rising tiles".
describe.each(surfaces)('%s', (name, surface) => {
  test("a moderator sees the song's level, not its cover's, and rates the song from it", async () => {
    const { id } = await renderSong(surface, {
      viewer: moderator,
      songLevel: NsfwLevel.PG13,
      coverLevel: NsfwLevel.PG,
    });
    await expect.element(songBadge()).toHaveTextContent('PG-13');
    await songBadge().click();

    const dialog = page.getByRole('dialog', { name: 'Song ratings' });
    await expect.element(dialog.getByText(/Rates the whole song and locks it/)).toBeVisible();
    await dialog.getByText('X', { exact: true }).click();
    await dialog.getByRole('button', { name: 'Not defined' }).click();

    await expect.element(songBadge()).toHaveTextContent('X');
    expect(wire.callsTo('image.updateImageNsfwLevel').map((call) => call.input)).toEqual([
      expect.objectContaining({ id, nsfwLevel: NsfwLevel.X }),
    ]);
  });

  test("the song's owner sees its level and votes, with no word of locking", async () => {
    await renderSong(surface, { viewer: owner });
    await songBadge().click();

    await expect.element(page.getByRole('dialog', { name: 'Vote for song rating' })).toBeVisible();
    await expect.element(page.getByText(/locks it/)).not.toBeInTheDocument();
    // A raise applies at once, so it asks first.
    await page.getByRole('dialog').getByText('X', { exact: true }).click();
    await expect.element(page.getByText(/Raise this song to X\?/)).toBeVisible();
  });

  test('a member sees no level, and an R song under a PG cover is not blurred', async () => {
    const { id } = await renderSong(surface, { viewer: member, songLevel: NsfwLevel.R });

    await expect.poll(() => coverRequested(id)).toBe(true);
    await expect.element(songBadge()).not.toBeInTheDocument();
    await expect.element(showCover()).not.toBeInTheDocument();
  });

  test('an R cover is blurred until the member shows it', async () => {
    const { id } = await renderSong(surface, { viewer: member, coverLevel: NsfwLevel.R });

    await expect.element(showCover()).toBeInTheDocument();
    expect(coverRequested(id)).toBe(false);
    // A row's thumbnail has no room for both, so there the eye takes the play button's place.
    await expect.poll(() => playButton().elements().length).toBe(name === 'a Song Row' ? 0 : 1);
    await showCover().click();
    await expect.poll(() => coverRequested(id)).toBe(true);
    await expect.element(playButton()).toBeInTheDocument();
    const hideCover = page.getByRole('button', { name: 'Hide cover' });
    // The play button has taken the eye's place on a row, so a row has no way to hide it again.
    if (name === 'a Song Row') {
      await expect.element(hideCover).not.toBeInTheDocument();
      return;
    }
    await hideCover.click();
    await expect.element(showCover()).toBeInTheDocument();
  });

  test('an R cover shows when the viewer turned blurring off', async () => {
    const { id } = await renderSong(surface, {
      viewer: member,
      coverLevel: NsfwLevel.R,
      blur: false,
    });

    await expect.poll(() => coverRequested(id)).toBe(true);
    await expect.element(showCover()).not.toBeInTheDocument();
  });

  test("blurs by the cover's live level when it differs from the covers read", async () => {
    const { id } = await renderSong(surface, { viewer: member, coverLevel: NsfwLevel.PG });
    await expect.poll(() => coverRequested(id)).toBe(true);
    imageStore.setImage(id + 1000, { nsfwLevel: NsfwLevel.R });

    await expect.element(showCover()).toBeInTheDocument();
  });
});

// The song's page guards the whole song by its own level, so its eye is a different image's toggle.
describe('a cover on a row and on its song page', () => {
  // Opened from a profile or a post, the page's guard is keyed by that instead of the song.
  const rowAndPage = (song: ImagesInfiniteModel, connect: ConnectProps = {}) => (
    <>
      <SongRow data={song} index={0} />
      <ImageGuard2 image={song} explain={false} {...connect}>
        {(show) => (
          <div style={{ width: 900, height: 600 }}>
            <ImageGuard2.BlurToggle />
            <SongDetailStage image={song} revealed={show} />
          </div>
        )}
      </ImageGuard2>
    </>
  );
  const blurredArt = () => page.getByTestId('song-cover-blurred');
  const pageEye = (name: 'Show content' | 'Hide content') => page.getByRole('button', { name });
  const mature = { viewer: member, songLevel: NsfwLevel.R, coverLevel: NsfwLevel.R };

  test('showing it on the row shows it on the page, and leaves the song itself hidden', async () => {
    await renderSong(rowAndPage, mature);
    await expect.element(blurredArt()).toBeInTheDocument();

    await showCover().click();
    await expect.element(blurredArt()).not.toBeInTheDocument();
    await expect.element(pageEye('Show content')).toBeInTheDocument();
  });

  test('showing the song on its page shows the cover on the row', async () => {
    await renderSong(rowAndPage, mature);
    await expect.element(showCover()).toBeInTheDocument();

    await pageEye('Show content').click();
    await expect.element(showCover()).not.toBeInTheDocument();
    await expect.element(blurredArt()).not.toBeInTheDocument();
  });

  test('so does a page opened from a profile, and hiding the song hides both again', async () => {
    await renderSong(
      (song) => rowAndPage(song, { connectType: 'user', connectId: `artist-${song.id}` }),
      mature
    );
    await pageEye('Show content').click();
    await expect.element(showCover()).not.toBeInTheDocument();
    await expect.element(blurredArt()).not.toBeInTheDocument();

    await pageEye('Hide content').click();
    await expect.element(showCover()).toBeInTheDocument();
  });

  test('a card can hide a cover that showing the song revealed', async () => {
    await renderSong(
      (song) => (
        <>
          <SongCard data={song} height={340} />
          {rowAndPage(song)}
        </>
      ),
      mature
    );
    await pageEye('Show content').click();
    await page.getByRole('button', { name: 'Hide cover' }).click();
    await expect.element(showCover().first()).toBeInTheDocument();
  });

  test('showing a song leaves a cover rated higher than it blurred', async () => {
    await renderSong(rowAndPage, { ...mature, coverLevel: NsfwLevel.X });
    await pageEye('Show content').click();
    await expect.element(pageEye('Hide content')).toBeInTheDocument();
    // The row still has its eye, and the page asks for the cover by itself.
    await expect.element(showCover()).toBeInTheDocument();
    await expect.element(page.getByText(/Cover.rated/)).toBeInTheDocument();
    expect(blurredArt().elements()).toHaveLength(1);
  });
});
