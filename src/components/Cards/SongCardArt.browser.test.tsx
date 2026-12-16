import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { AspectRatioImageCard } from '~/components/CardTemplates/AspectRatioImageCard';
import { PostsCard } from '~/components/Post/Infinite/PostsCard';
import { SelectableImageCard } from '~/components/Collections/AddUserContentModal';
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
const coverUrl = (songId: number) => `a1b2c3d4-0000-4000-8000-${String(songId).padStart(12, '0')}`;
const SONG_URL = 'a1b2c3d4-0000-4000-8000-ffffffffffff';
/* eslint-enable local-rules/no-unloadable-image-fixture */

const failedSrcs = recordImageLoadErrors();

// Every <img> src the page has mounted. A blurred card's cover would mount in the same commit as its
// visible neighbour's (both read the same batch), so this record is complete once that one mounts.
const mountedSrcs: string[] = [];
const imgObserver = new MutationObserver((mutations) => {
  for (const { addedNodes } of mutations)
    for (const node of addedNodes)
      if (node instanceof Element)
        for (const img of [node, ...node.querySelectorAll('img')])
          if (img instanceof HTMLImageElement) mountedSrcs.push(img.src);
});
imgObserver.observe(document.body, { childList: true, subtree: true });
const coverRequests: number[][] = [];
beforeEach(() => {
  coverRequests.length = 0;
  mountedSrcs.length = 0;
});

function songAt(id: number, nsfwLevel = NsfwLevel.PG) {
  return {
    id,
    url: SONG_URL,
    type: MediaType.audio,
    name: 'song.mp3',
    metadata: null,
    nsfwLevel,
    userId: 2,
    hash: null,
    width: null,
    height: null,
  };
}
const song = songAt(7);
// A song the viewer has blurred (R, with every mature level blurred) whose cover is PG, so only the
// blur, not the browsing-level filter on covers, keeps the cover hidden.
const blurredSong = songAt(9, NsfwLevel.R);

type CoverAnswer = 'served' | 'none' | 'unanswered';

function onNetwork(
  ui: React.ReactElement,
  { music = true, covers = 'served' }: { music?: boolean; covers?: CoverAnswer } = {}
) {
  const answer = (path: string, input: unknown) => {
    if (path !== 'image.getSongCovers') return undefined;
    const { ids } = input as { ids: number[] };
    coverRequests.push(ids);
    if (covers === 'unanswered') return undefined;
    if (covers === 'none') return [];
    return ids.map(
      (songId) => ({ songId, url: coverUrl(songId), nsfwLevel: NsfwLevel.PG } as PlayerSongCover)
    );
  };
  return (
    <ScriptedTrpcNetwork answer={answer}>
      <FeatureFlagsProvider flags={{ music } as FeatureAccess}>
        <IntersectionObserverProvider>
          <div style={{ width: 300 }}>{ui}</div>
        </IntersectionObserverProvider>
      </FeatureFlagsProvider>
    </ScriptedTrpcNetwork>
  );
}

function renderOnNetwork(
  ui: React.ReactElement,
  options?: { music?: boolean; covers?: CoverAnswer }
) {
  return renderWithProviders(onNetwork(ui, options));
}

const coverLoaded = (songId: number) => failedSrcs.some((src) => src.includes(coverUrl(songId)));

async function expectCoverRendered(songId = song.id) {
  await expect.poll(() => coverLoaded(songId), { timeout: 5000 }).toBe(true);
  expect(document.querySelector('audio')).toBeNull();
}

const coverMounted = (songId: number) => mountedSrcs.some((src) => src.includes(coverUrl(songId)));

async function expectBlurredCoverHidden() {
  await expect.poll(() => coverMounted(song.id), { timeout: 5000 }).toBe(true);
  expect(coverRequests.flat()).toContain(blurredSong.id);
  expect(coverMounted(blurredSong.id)).toBe(false);
}

describe('a song on a card built for images', () => {
  test('a post card shows the cover and opens the post', async () => {
    renderOnNetwork(<AspectRatioImageCard href="/posts/3" alt="My post" image={song} />);

    await expectCoverRendered();
    await expect
      .element(page.getByRole('link', { name: 'My post' }))
      .toHaveAttribute('href', '/posts/3');
  });

  test('a profile Posts tab card shows the cover and opens the post', async () => {
    const post = {
      id: 3,
      images: [song],
      imageCount: 1,
      stats: null,
      cosmetic: null,
      publishedAt: new Date('2026-01-01'),
      user: { id: 99 },
    };
    renderOnNetwork(<PostsCard data={post as never} />);

    await expectCoverRendered();
    expect(document.querySelector('a[href="/posts/3"]')).not.toBeNull();
  });

  test('a selectable card (collection select mode, review) toggles on click', async () => {
    const toggle = vi.fn();
    renderOnNetwork(<AspectRatioImageCard onClick={toggle} image={song} />);

    await expectCoverRendered();
    await userEvent.click(page.getByTestId('music-cover-placeholder'));
    expect(toggle).toHaveBeenCalledTimes(1);
  });

  test('a blurred song card shows the default art, not its cover', async () => {
    renderOnNetwork(
      <>
        <AspectRatioImageCard href="/posts/1" image={song} />
        <AspectRatioImageCard href="/posts/2" image={blurredSong} />
      </>
    );

    await expectBlurredCoverHidden();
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

  test('a blurred notification thumbnail shows the default art, not its cover', async () => {
    renderOnNetwork(
      <>
        <NotificationThumbnail image={song as never} />
        <NotificationThumbnail image={blurredSong as never} />
      </>
    );

    await expectBlurredCoverHidden();
  });

  test('an add-to-collection picker card shows the cover and toggles on click', async () => {
    renderOnNetwork(<SelectableImageCard data={song as never} />);

    await expectCoverRendered();
    const checkbox = page.getByRole('checkbox');
    await expect.element(checkbox).not.toBeChecked();
    await userEvent.click(page.getByTestId('music-cover-placeholder'));
    await expect.element(checkbox).toBeChecked();
  });

  test('a blurred add-to-collection picker card shows the default art, not its cover', async () => {
    renderOnNetwork(
      <>
        <SelectableImageCard data={song as never} />
        <SelectableImageCard data={blurredSong as never} />
      </>
    );

    await expectBlurredCoverHidden();
  });

  test('song cards outside a song feed read their covers in one request', async () => {
    renderOnNetwork(
      <>
        <NotificationThumbnail image={songAt(7) as never} />
        <NotificationThumbnail image={songAt(8) as never} />
        <ImageCover
          data={{ id: 1, userId: 2, type: null, mode: null }}
          coverImages={[songAt(10), songAt(11)]}
        />
      </>
    );

    await expect.poll(() => [7, 8, 10, 11].every(coverLoaded), { timeout: 5000 }).toBe(true);
    expect(coverRequests).toHaveLength(1);
    expect([...coverRequests[0]].sort((a, b) => a - b)).toEqual([7, 8, 10, 11]);
  });

  test('a song card mounted again reads no cover that was already read', async () => {
    const thumbnails = (ids: number[]) =>
      onNetwork(
        <>
          {ids.map((id) => (
            <NotificationThumbnail key={id} image={songAt(id) as never} />
          ))}
        </>
      );
    const { rerender } = await renderWithProviders(thumbnails([7, 8]));
    await expect.poll(() => [7, 8].every(coverLoaded), { timeout: 5000 }).toBe(true);

    // Scrolled out of view, then back with a new song beside them.
    await rerender(thumbnails([]));
    await rerender(thumbnails([7, 8, 12]));

    await expect.poll(() => coverLoaded(12), { timeout: 5000 }).toBe(true);
    expect(coverRequests).toEqual([[7, 8], [12]]);
  });

  test('without the music flag a song asks for no cover and shows the default art', async () => {
    renderOnNetwork(
      <>
        <NotificationThumbnail image={song as never} />
        <AspectRatioImageCard href="/posts/1" image={songAt(8)} />
        {/* A viewer with the flag on the same page: its read proves the batch went out. */}
        <FeatureFlagsProvider flags={{ music: true } as FeatureAccess}>
          <NotificationThumbnail image={songAt(12) as never} />
        </FeatureFlagsProvider>
      </>,
      { music: false }
    );

    await expect.poll(() => coverRequests.flat(), { timeout: 5000 }).toContain(12);
    expect(coverRequests.flat()).not.toContain(song.id);
    expect(coverRequests.flat()).not.toContain(8);
    expect(coverMounted(song.id) || coverMounted(8)).toBe(false);
    await expect.element(page.getByTestId('music-cover-placeholder').first()).toBeVisible();
    expect(document.querySelector('audio')).toBeNull();
  });

  test('a blurred song shows a plain tile under a guard that names it a song', async () => {
    renderOnNetwork(<AspectRatioImageCard href="/posts/1" image={blurredSong} />);

    await expect.poll(() => coverRequests.flat(), { timeout: 5000 }).toContain(blurredSong.id);
    await expect.element(page.getByText('This song is rated')).toBeVisible();
    expect(page.getByText('This image is rated').elements()).toHaveLength(0);
    await expect.element(page.getByTestId('song-cover-tile')).toBeInTheDocument();
    expect(page.getByTestId('music-cover-placeholder').elements()).toHaveLength(0);
    // Only the loading tile pulses: a blurred one is not waiting on anything.
    expect(page.getByTestId('song-cover-tile').element().className).not.toContain('animate-pulse');
  });

  test('a song whose cover is still being read shows a pulsing plain tile', async () => {
    renderOnNetwork(<NotificationThumbnail image={song as never} />, { covers: 'unanswered' });

    await expect.poll(() => coverRequests.flat(), { timeout: 5000 }).toContain(song.id);
    await expect.element(page.getByTestId('song-cover-tile')).toBeInTheDocument();
    expect(page.getByTestId('music-cover-placeholder').elements()).toHaveLength(0);
    expect(page.getByTestId('song-cover-tile').element().className).toContain(
      'motion-safe:animate-pulse'
    );
  });

  test('a song the read finds no cover for shows the default song art', async () => {
    renderOnNetwork(<NotificationThumbnail image={song as never} />, { covers: 'none' });

    await expect
      .element(page.getByTestId('music-cover-placeholder'), { timeout: 5000 })
      .toBeVisible();
    expect(coverRequests.flat()).toContain(song.id);
    expect(page.getByTestId('song-cover-tile').elements()).toHaveLength(0);
  });
});
