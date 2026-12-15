import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { HiddenPreferencesProvider } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import { ShowcaseOwnItemsPicker } from '~/components/Profile/ShowcaseOwnItemsPicker';
import { NsfwLevel } from '~/server/common/enums';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import { MediaType } from '~/shared/utils/prisma/enums';
import { recordImageLoadErrors } from '../../../../test/image-load-errors';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';
import { renderWithProviders } from '../../../../test/component-setup';

// A post whose first item is a song: its picker tile showed an audio player (no cover), and a tap
// on it played the song instead of adding the post.

const POST_ID = 41;
const SONG_ID = 900;
/* eslint-disable local-rules/no-unloadable-image-fixture -- the cover's failed load is what is asserted */
const COVER_URL = 'a1b2c3d4-0000-4000-8000-000000000900';
/* eslint-enable local-rules/no-unloadable-image-fixture */
// Nothing serves an image in the test browser: a cover that rendered shows up as a failed load.
const failedSrcs = recordImageLoadErrors();

function answer(path: string, input: unknown) {
  if (path === 'hiddenPreferences.getHidden') return {};
  if (path === 'post.getInfinite')
    return {
      nextCursor: undefined,
      items: [
        {
          id: POST_ID,
          title: 'My song post',
          nsfwLevel: NsfwLevel.PG,
          images: [
            { id: SONG_ID, type: MediaType.audio, url: 'song-audio-file', nsfwLevel: NsfwLevel.PG },
          ],
        },
      ],
    };
  if (path === 'image.getSongCovers')
    return (input as { ids: number[] }).ids
      .filter((id) => id === SONG_ID)
      .map((songId) => ({ songId, url: COVER_URL, nsfwLevel: NsfwLevel.PG }));
  return undefined;
}

describe('the folder picker, on a post that opens with a song', () => {
  test("shows the song's cover rather than a player, and a tap adds the post", async () => {
    const onToggle = vi.fn();
    await renderWithProviders(
      <ScriptedTrpcNetwork answer={answer}>
        <BrowserSettingsProvider>
          <HiddenPreferencesProvider>
            <ShowcaseOwnItemsPicker
              userId={1}
              username="owner"
              kinds={['Post']}
              listName="folder"
              selected={[]}
              limit={10}
              onToggle={onToggle}
            />
          </HiddenPreferencesProvider>
        </BrowserSettingsProvider>
      </ScriptedTrpcNetwork>,
      { flags: { music: true } }
    );

    const tile = page.getByRole('button', { name: 'Add to folder: My song post' });
    await expect.element(tile).toBeVisible();
    expect(tile.element().querySelector('audio')).toBeNull();
    // Read by the song's own id, not the post's.
    await expect
      .poll(() => failedSrcs.some((src) => src.includes(COVER_URL)), { timeout: 5000 })
      .toBe(true);

    await tile.click();
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onToggle).toHaveBeenCalledWith({ entityType: 'Post', entityId: POST_ID });
  });
});
