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
// eslint-disable-next-line local-rules/no-unloadable-image-fixture -- the cover's failed load is what is asserted
const COVER_URL = 'a1b2c3d4-0000-4000-8000-000000000007';
const failedSrcs = recordImageLoadErrors();

const SONG_ID = 7;
const coverRequests: number[][] = [];
beforeEach(() => {
  coverRequests.length = 0;
});

function renderFeedSong(covers: 'served' | 'none' | 'unanswered') {
  const answer = (path: string, input: unknown) => {
    if (path !== 'image.getSongCovers') return undefined;
    const { ids } = input as { ids: number[] };
    coverRequests.push(ids);
    if (covers === 'unanswered') return undefined;
    if (covers === 'none') return [];
    return ids.map(
      (songId) => ({ songId, url: COVER_URL, nsfwLevel: NsfwLevel.PG } as PlayerSongCover)
    );
  };
  return renderWithProviders(
    <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
      <FeatureFlagsProvider flags={{ music: true } as FeatureAccess}>
        <FeedSongsProvider images={[{ id: SONG_ID, type: MediaType.audio }]}>
          <div style={{ width: 200, height: 200 }}>
            <SongCardArt songId={SONG_ID} showCover width={200} iconSize={32} />
          </div>
        </FeedSongsProvider>
      </FeatureFlagsProvider>
    </ScriptedTrpcNetwork>
  );
}

describe('a song in a songs feed', () => {
  test('shows the loading tile, not the no-cover art, while the feed reads its covers', async () => {
    await renderFeedSong('unanswered');

    await expect.poll(() => coverRequests.flat(), { timeout: 5000 }).toContain(SONG_ID);
    await expect.element(page.getByTestId('song-cover-tile')).toBeInTheDocument();
    expect(page.getByTestId('music-cover-placeholder').elements()).toHaveLength(0);
  });

  test('shows the no-cover art once the read answers without a cover', async () => {
    await renderFeedSong('none');

    await expect
      .element(page.getByTestId('music-cover-placeholder'), { timeout: 5000 })
      .toBeVisible();
    expect(page.getByTestId('song-cover-tile').elements()).toHaveLength(0);
  });

  test('shows the cover once the read answers with one, in one request', async () => {
    await renderFeedSong('served');

    await expect
      .poll(() => failedSrcs.some((src) => src.includes(COVER_URL)), { timeout: 5000 })
      .toBe(true);
    expect(page.getByTestId('song-cover-tile').elements()).toHaveLength(0);
    expect(coverRequests).toEqual([[SONG_ID]]);
  });
});
