import type { QueryClient } from '@tanstack/react-query';
import { useQueryClient } from '@tanstack/react-query';
import { beforeEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { SongCardArt } from '~/components/Cards/SongCardArt';
import { FeedSongsProvider } from '~/components/Music/FeedSongList';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import { NsfwLevel } from '~/server/common/enums';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import type { PlayerSongCover } from '~/server/services/post.service';
import { MediaType } from '~/shared/utils/prisma/enums';
import { recordImageLoadErrors } from '../../../../test/image-load-errors';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';
import { renderWithProviders } from '../../../../test/component-setup';

// Nothing serves an image in the test browser, so a rendered cover fails to load and its failed
// request is the trace that it rendered.
/* eslint-disable local-rules/no-unloadable-image-fixture -- the cover's failed load is what is asserted */
const coverUrl = (songId: number) => `a1b2c3d4-0000-4000-8000-${String(songId).padStart(12, '0')}`;
/* eslint-enable local-rules/no-unloadable-image-fixture */
const failedSrcs = recordImageLoadErrors();
const coverLoaded = (songId: number) => failedSrcs.some((src) => src.includes(coverUrl(songId)));

const SONG_ID = 7;

type CoverAnswer = 'served' | 'none' | 'unanswered' | 'error';
/** How the next `image.getSongCovers` read is answered; each test sets it. */
let covers: CoverAnswer = 'served';
const coverRequests: number[][] = [];
let queryClient: QueryClient | undefined;
beforeEach(() => {
  coverRequests.length = 0;
  covers = 'served';
});

function answer(path: string, input: unknown) {
  if (path !== 'image.getSongCovers') return undefined;
  const { ids } = input as { ids: number[] };
  coverRequests.push(ids);
  if (covers === 'unanswered') return undefined;
  if (covers === 'error') throw new Error('covers read failed');
  if (covers === 'none') return [];
  return ids.map(
    (songId) => ({ songId, url: coverUrl(songId), nsfwLevel: NsfwLevel.PG } as PlayerSongCover)
  );
}

function CaptureQueryClient() {
  queryClient = useQueryClient();
  return null;
}

function feed(songIds: number[]) {
  return (
    <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
      <CaptureQueryClient />
      <FeatureFlagsProvider flags={{ music: true } as FeatureAccess}>
        <FeedSongsProvider images={songIds.map((id) => ({ id, type: MediaType.audio }))}>
          {songIds.map((id) => (
            <div key={id} data-song={id} style={{ width: 200, height: 200 }}>
              <SongCardArt songId={id} showCover width={200} iconSize={32} />
            </div>
          ))}
        </FeedSongsProvider>
      </FeatureFlagsProvider>
    </ScriptedTrpcNetwork>
  );
}

const inSong = (songId: number, selector: string) =>
  document.querySelector(`[data-song="${songId}"] ${selector}`);
const showsTile = (songId: number) => !!inSong(songId, '[data-testid="song-cover-tile"]');

describe('a song in a songs feed', () => {
  test('shows the loading tile, not the no-cover art, while the feed reads its covers', async () => {
    covers = 'unanswered';
    await renderWithProviders(feed([SONG_ID]));

    await expect.poll(() => coverRequests.flat(), { timeout: 5000 }).toContain(SONG_ID);
    await expect.element(page.getByTestId('song-cover-tile')).toBeInTheDocument();
    expect(page.getByTestId('music-cover-placeholder').elements()).toHaveLength(0);
  });

  test('shows the no-cover art once the read answers without a cover', async () => {
    covers = 'none';
    await renderWithProviders(feed([SONG_ID]));

    await expect
      .element(page.getByTestId('music-cover-placeholder'), { timeout: 5000 })
      .toBeVisible();
    expect(page.getByTestId('song-cover-tile').elements()).toHaveLength(0);
  });

  test('shows the no-cover art, not the loading tile, when the read fails', async () => {
    covers = 'error';
    await renderWithProviders(feed([SONG_ID]));

    await expect
      .element(page.getByTestId('music-cover-placeholder'), { timeout: 5000 })
      .toBeVisible();
    expect(coverRequests.flat()).toContain(SONG_ID);
    expect(page.getByTestId('song-cover-tile').elements()).toHaveLength(0);
  });

  test('shows the cover once the read answers with one, in one request', async () => {
    await renderWithProviders(feed([SONG_ID]));

    await expect.poll(() => coverLoaded(SONG_ID), { timeout: 5000 }).toBe(true);
    expect(page.getByTestId('song-cover-tile').elements()).toHaveLength(0);
    expect(coverRequests).toEqual([[SONG_ID]]);
  });

  test('a song a growing feed adds shows the loading tile until the reload lands', async () => {
    const { rerender } = await renderWithProviders(feed([7, 8]));
    await expect.poll(() => [7, 8].every(coverLoaded), { timeout: 5000 }).toBe(true);

    // The next page adds a song to the same chunk; its reload is still in flight.
    covers = 'unanswered';
    await rerender(feed([7, 8, 9]));
    await expect.poll(() => coverRequests.at(-1), { timeout: 5000 }).toEqual([7, 8, 9]);
    await expect.poll(() => showsTile(9), { timeout: 5000 }).toBe(true);
    expect(inSong(9, '[data-testid="music-cover-placeholder"]')).toBeNull();
    // The songs already read keep their covers rather than turning back into loading tiles.
    expect(showsTile(7) || showsTile(8)).toBe(false);

    // The reload lands.
    covers = 'served';
    // An unanswered read never settles, so it is cancelled and sent again, now answered.
    const coverReads = { queryKey: [['image', 'getSongCovers']] };
    await queryClient?.cancelQueries(coverReads);
    await queryClient?.refetchQueries({ ...coverReads, type: 'active' });
    await expect.poll(() => coverLoaded(9), { timeout: 5000 }).toBe(true);
    expect([7, 8, 9].filter(showsTile)).toEqual([]);
  });
});
