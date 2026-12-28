import '@mantine/core/styles.layer.css';
import '~/styles/globals.css';
import { afterEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { BrowsingModeOverrideCtx } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { SongListProviders } from '~/components/Music/FeedSongList';
import { SongCard } from '~/components/Music/SongCard';
import { SongRow } from '~/components/Music/SongRow';
import { NsfwLevel } from '~/server/common/enums';
import type { ImagesInfiniteModel } from '~/server/services/image.service';
import {
  allBrowsingLevelsFlag,
  nsfwBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';
import { recordImageLoadErrors } from '../../../../test/image-load-errors';
import { installTrpcWire, renderWithTrpcWire } from '../../../../test/trpcWireHarness';

// Nothing serves an image in the test browser, so a rendered cover fails to load and its failed
// request is the trace that it rendered.
const coverUrl = (songId: number) => `a1b2c3d4-0000-4000-8000-${String(songId).padStart(12, '0')}`;
const failedSrcs = recordImageLoadErrors();
const coverRequested = (songId: number) => failedSrcs.some((src) => src.includes(coverUrl(songId)));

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
  wire = installTrpcWire({
    'image.getSongCovers': () => [
      { songId: id, id: id + 1000, url: coverUrl(id), hash: null, nsfwLevel: coverLevel },
    ],
    'image.getSongPlays': () => ({}),
    'image.updateImageNsfwLevel': () => ({ applied: true }),
  });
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
  await renderWithTrpcWire(
    <BrowsingModeOverrideCtx.Provider
      value={{
        userBrowsingLevel: allBrowsingLevelsFlag,
        blurLevels: blur ? nsfwBrowsingLevelsFlag : 0,
      }}
    >
      <SongListProviders name="All music" songs={[song]}>
        {surface(song)}
      </SongListProviders>
    </BrowsingModeOverrideCtx.Provider>,
    { viewer, flags: {} }
  );
  return { id };
}

const songBadge = () => page.getByRole('button', { name: /^Set song rating/ });
const coverTile = () => page.getByTestId('song-cover-tile');
const showCover = () => page.getByRole('button', { name: 'Show cover' });

describe.each(surfaces)('%s', (_name, surface) => {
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
  });

  test('a member sees no level, and an R song under a PG cover is not blurred', async () => {
    const { id } = await renderSong(surface, { viewer: member, songLevel: NsfwLevel.R });

    await expect.poll(() => coverRequested(id)).toBe(true);
    await expect.element(songBadge()).not.toBeInTheDocument();
    await expect.element(showCover()).not.toBeInTheDocument();
  });

  test('an R cover is blurred until the member shows it, and can be hidden again', async () => {
    const { id } = await renderSong(surface, { viewer: member, coverLevel: NsfwLevel.R });

    await expect.element(showCover()).toBeInTheDocument();
    await expect.element(coverTile()).toBeInTheDocument();
    expect(coverRequested(id)).toBe(false);
    await showCover().click();
    await expect.poll(() => coverRequested(id)).toBe(true);
    await expect
      .element(page.getByRole('button', { name: 'Play Midnight Arcade' }))
      .toBeInTheDocument();
    await page.getByRole('button', { name: 'Hide cover' }).click();
    await expect.element(coverTile()).toBeInTheDocument();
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
});
