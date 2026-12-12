import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import type { FolderItem } from '~/components/Profile/Folders/folder.utils';
import { FolderThumb } from '~/components/Profile/Folders/FolderThumb';
import { NsfwLevel } from '~/server/common/enums';
import { MediaType } from '~/shared/utils/prisma/enums';
import { ScriptedTrpcNetwork } from '../../../../../test/scriptedTrpcNetwork';
import { renderWithProviders } from '../../../../../test/component-setup';

// A folder item whose cover is a song: the thumb drew a native audio player, which took the
// tile's taps as play/pause.

const SONG_ID = 900;

function answer(path: string) {
  if (path === 'image.getSongCovers') return [];
  return undefined;
}

const songPost = (nsfwLevel: NsfwLevel) =>
  ({
    type: 'Post',
    id: 41,
    data: {
      id: 41,
      images: [
        {
          id: SONG_ID,
          type: MediaType.audio,
          url: 'song-audio-file',
          nsfwLevel,
          hash: 'LEHV6nWB2yk8pyo0adR*.7kCMdnj',
          width: 512,
          height: 512,
        },
      ],
    },
  } as unknown as FolderItem);

const renderThumb = (item: FolderItem) =>
  renderWithProviders(
    <ScriptedTrpcNetwork answer={answer}>
      <div style={{ width: 96, height: 96 }}>
        <FolderThumb item={item} />
      </div>
    </ScriptedTrpcNetwork>,
    { flags: { music: true } }
  );

describe('FolderThumb, for a song cover', () => {
  test('shows song art, not an audio player', async () => {
    await renderThumb(songPost(NsfwLevel.PG));
    await expect
      .element(page.getByTestId('music-cover-placeholder'), { timeout: 5000 })
      .toBeVisible();
    expect(document.querySelector('audio')).toBeNull();
  });

  test('a song above the blur levels shows its hash, not its art', async () => {
    await renderThumb(songPost(NsfwLevel.R));
    await expect.poll(() => document.querySelector('canvas')).not.toBeNull();
    expect(page.getByTestId('music-cover-placeholder').elements()).toHaveLength(0);
    expect(page.getByTestId('song-cover-tile').elements()).toHaveLength(0);
    expect(document.querySelector('audio')).toBeNull();
  });
});
