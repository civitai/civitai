import { describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { AspectRatioImageCard } from '~/components/CardTemplates/AspectRatioImageCard';
import { IntersectionObserverProvider } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { NotificationThumbnail } from '~/components/Notifications/NotificationThumbnail';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import { NsfwLevel } from '~/server/common/enums';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import type { PlayerSongCover } from '~/server/services/post.service';
import { MediaType } from '~/shared/utils/prisma/enums';
import { recordImageLoadErrors } from '../../../test/image-load-errors';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';
import { renderWithProviders } from '../../../test/component-setup';
import { ImageCover } from './CollectionCard';

// Cards built for images used to hand a song to EdgeMedia, which renders a bare `<audio controls>`:
// no cover, and the controls take the card's click.

// Nothing serves an image in the test browser, so a rendered cover fails to load and its failed
// request is the trace that it rendered.
/* eslint-disable local-rules/no-unloadable-image-fixture -- the cover's failed load is what is asserted */
const COVER_URL = 'a1b2c3d4-0000-4000-8000-000000000007';
const SONG_URL = 'a1b2c3d4-0000-4000-8000-000000000008';
/* eslint-enable local-rules/no-unloadable-image-fixture */

const failedSrcs = recordImageLoadErrors();

const SONG_ID = 7;
const song = {
  id: SONG_ID,
  url: SONG_URL,
  type: MediaType.audio,
  name: 'song.mp3',
  metadata: null,
  nsfwLevel: NsfwLevel.PG,
  userId: 2,
  hash: null,
  width: null,
  height: null,
};
const cover = { songId: SONG_ID, url: COVER_URL, nsfwLevel: NsfwLevel.PG } as PlayerSongCover;

function renderOnNetwork(ui: React.ReactElement, covers: PlayerSongCover[] = [cover]) {
  return renderWithProviders(
    <ScriptedTrpcNetwork answer={(path) => (path === 'image.getSongCovers' ? covers : undefined)}>
      <FeatureFlagsProvider flags={{} as FeatureAccess}>
        <IntersectionObserverProvider>
          <div style={{ width: 300 }}>{ui}</div>
        </IntersectionObserverProvider>
      </FeatureFlagsProvider>
    </ScriptedTrpcNetwork>
  );
}

async function expectCoverRendered() {
  await expect.poll(() => failedSrcs.some((src) => src.includes(COVER_URL))).toBe(true);
  expect(document.querySelector('audio')).toBeNull();
}

describe('a song on a card built for images', () => {
  test('a post card shows the cover and opens the post', async () => {
    renderOnNetwork(<AspectRatioImageCard href="/posts/3" alt="My post" image={song} />);

    await expectCoverRendered();
    await expect
      .element(page.getByRole('link', { name: 'My post' }))
      .toHaveAttribute('href', '/posts/3');
  });

  test('a selectable card (collection select mode, review) toggles on click', async () => {
    const toggle = vi.fn();
    renderOnNetwork(<AspectRatioImageCard onClick={toggle} image={song} />);

    await expectCoverRendered();
    await userEvent.click(page.getByTestId('music-cover-placeholder'));
    expect(toggle).toHaveBeenCalledTimes(1);
  });

  test('a collection cover shows the cover', async () => {
    renderOnNetwork(
      <ImageCover data={{ id: 1, userId: 2, type: null, mode: null }} coverImages={[song]} />
    );

    await expectCoverRendered();
  });

  test('a notification thumbnail shows the cover', async () => {
    renderOnNetwork(<NotificationThumbnail image={song as never} />);

    await expectCoverRendered();
  });

  test('a song with no cover shows the default song art', async () => {
    renderOnNetwork(<NotificationThumbnail image={song as never} />, []);

    await expect.element(page.getByTestId('music-cover-placeholder')).toBeVisible();
    expect(document.querySelector('audio')).toBeNull();
    expect(failedSrcs).toEqual([]);
  });
});
