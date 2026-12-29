import { page } from 'vitest/browser';
import { beforeEach, describe, expect, test } from 'vitest';
import { renderAtViewport } from '../../../../test/geometry-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';
import { BrowsingLevelProvider } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { SignedOutSessionProvider } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { HiddenPreferencesProvider } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import { ImagesAsPostsCard } from '~/components/Image/AsPosts/ImagesAsPostsCard';
import { ImagesAsPostsInfiniteProvider } from '~/components/Image/AsPosts/ImagesAsPostsInfiniteProvider';
import { FeedSongListProvider } from '~/components/Music/FeedSongList';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import type { ImagesAsPostModel } from '~/server/controllers/image.controller';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { NsfwLevel } from '~/server/common/enums';
import { useMusicPlayerStore } from '~/store/music-player.store';

const MODEL_OWNER = 9;

const item = (id: number, type: 'audio' | 'image', title?: string) => ({
  id,
  type,
  url: `media-${id}`,
  name: null,
  width: type === 'image' ? 1000 : null,
  height: type === 'image' ? 1000 : null,
  hash: null,
  nsfwLevel: 1,
  metadata: { title, duration: 185 },
  tagIds: [],
  reactions: [],
  modelVersionIds: [2],
  user: { id: 100 + id, username: `artist${id}` },
  stats: { likeCountAllTime: 3, commentCountAllTime: 1 },
});
const post = (postId: number, images: ReturnType<typeof item>[], extra = {}) =>
  ({
    postId,
    images: images.map((image) => ({ ...image, postId })),
    user: { id: 100 + images[0].id, username: `artist${images[0].id}` },
    publishedAt: new Date(),
    ...extra,
  } as unknown as ImagesAsPostModel);

/** `unrendered`: posts the gallery has loaded that are scrolled out of the virtual list. */
const renderGallery = (
  posts: ImagesAsPostModel[],
  unrendered: ImagesAsPostModel[] = [],
  {
    flags = {},
    answer = () => undefined,
  }: {
    flags?: Partial<FeatureAccess>;
    answer?: React.ComponentProps<typeof ScriptedTrpcNetwork>['answer'];
  } = {}
) =>
  renderAtViewport(
    <ScriptedTrpcNetwork answer={answer}>
      <SignedOutSessionProvider>
        <FeatureFlagsProvider flags={flags as FeatureAccess}>
          <BrowsingLevelProvider>
            <HiddenPreferencesProvider>
              <ImagesAsPostsInfiniteProvider
                value={{
                  source: { kind: 'model', model: { id: 1, user: { id: MODEL_OWNER } } as never },
                  filters: { modelId: 1, modelVersionId: 2 },
                  browsingLevel: 1,
                  modelVersions: [],
                  showModerationOptions: true,
                }}
              >
                <FeedSongListProvider
                  name="ACE-Step"
                  images={[...posts, ...unrendered].flatMap((p) => p.images)}
                >
                  {posts.map((data) => (
                    <div
                      key={data.postId}
                      data-testid={`post-${data.postId}`}
                      style={{ width: 320 }}
                    >
                      <ImagesAsPostsCard data={data} width={320} height={450} />
                    </div>
                  ))}
                </FeedSongListProvider>
              </ImagesAsPostsInfiniteProvider>
            </HiddenPreferencesProvider>
          </BrowsingLevelProvider>
        </FeatureFlagsProvider>
      </SignedOutSessionProvider>
    </ScriptedTrpcNetwork>
  );

const nextSlide = () => {
  page.getByTestId('post-1').element().querySelector<HTMLElement>('button.right-3')!.click();
};
const upNext = () => useMusicPlayerStore.getState().list.map((track) => track.title);

beforeEach(() => useMusicPlayerStore.getState().close());

describe('songs in a model gallery', () => {
  test('a one-song post plays in the site player with the rest of the gallery up next', async () => {
    await renderGallery(
      [post(1, [item(1, 'audio', 'Midnight Arcade')])],
      [
        post(2, [item(2, 'image'), item(3, 'audio', 'Palm Static')]),
        post(3, [item(4, 'audio', 'Chrome Heart')]),
      ]
    );
    await page.getByRole('button', { name: 'Play Midnight Arcade' }).click();

    expect(useMusicPlayerStore.getState().current?.title).toBe('Midnight Arcade');
    expect(useMusicPlayerStore.getState().listName).toBe('ACE-Step');
    expect(upNext()).toEqual(['Palm Static', 'Chrome Heart']);
    expect(document.querySelector('[data-testid^="post-"] audio')).toBeNull();
  });

  test("a song slide shows its title below the cover, clear of the carousel's controls", async () => {
    await renderGallery([
      post(1, [item(1, 'audio', 'Midnight Arcade'), item(2, 'audio', 'Palm Static')]),
    ]);
    const play = page.getByRole('button', { name: 'Play Midnight Arcade' });
    await expect.element(play).toBeInTheDocument();
    const card = page.getByTestId('post-1').element();
    const title = [...card.querySelectorAll('a')].find((a) => a.textContent === 'Midnight Arcade')!;
    const box = play.element().getBoundingClientRect();
    expect(title.getBoundingClientRect().top).toBeGreaterThan(box.bottom);
    const arrows = card.querySelectorAll('button.right-3, button.left-3');
    expect(arrows).toHaveLength(2);
    for (const arrow of arrows) expect(arrow.getBoundingClientRect().bottom).toBeLessThan(box.top);

    await play.click();
    expect(upNext()).toEqual(['Palm Static']);
  });

  test('a one-song post keeps the post header, with the song under it', async () => {
    await renderGallery([
      post(1, [item(1, 'audio', 'Midnight Arcade')], {
        user: { id: MODEL_OWNER, username: 'owner' },
        publishedAt: null,
        review: { id: 77, rating: 5, details: null, recommended: true },
      }),
    ]);
    const card = page.getByTestId('post-1');
    await expect.element(card.getByText('OP')).toBeInTheDocument();
    const hrefs = [...card.element().querySelectorAll('a')].map(
      (a) => a.getAttribute('href') ?? ''
    );
    expect(hrefs).toContain('/posts/1/edit');
    expect(hrefs.some((href) => href.includes('77'))).toBe(true);
    expect(card.element().querySelector('.tabler-icon-automatic-gearbox')).not.toBeNull();
    expect(card.getByText('owner', { exact: true }).elements()).toHaveLength(1);

    const cover = card.getByRole('link', { name: 'Open Midnight Arcade' });
    await expect.element(cover).toBeInTheDocument();
    expect(cover.element().getBoundingClientRect().top).toBeGreaterThanOrEqual(
      card.getByText('OP').element().getBoundingClientRect().bottom
    );
  });

  test("a song above the viewer's blur level is covered and cannot be played until shown", async () => {
    await renderGallery([
      post(1, [{ ...item(1, 'audio', 'Midnight Arcade'), nsfwLevel: NsfwLevel.XXX }]),
    ]);
    const play = page.getByRole('button', { name: 'Play Midnight Arcade' });
    await expect.element(page.getByText('This song is rated')).toBeInTheDocument();
    expect(play.elements()).toHaveLength(0);

    await page.getByRole('button', { name: 'Show', exact: true }).click();
    await expect.element(play).toBeInTheDocument();
  });

  test('one Show uncovers every song of a carousel post', async () => {
    const covered = (id: number, title: string) => ({
      ...item(id, 'audio', title),
      nsfwLevel: NsfwLevel.XXX,
    });
    await renderGallery([post(1, [covered(11, 'Midnight Arcade'), covered(12, 'Palm Static')])]);
    await expect.element(page.getByText('This song is rated').first()).toBeInTheDocument();
    expect(page.getByRole('button', { name: /^Play / }).elements()).toHaveLength(0);

    await page.getByRole('button', { name: 'Show', exact: true }).first().click();
    await expect
      .element(page.getByRole('button', { name: 'Play Midnight Arcade' }))
      .toBeInTheDocument();
    nextSlide();
    await expect
      .element(page.getByRole('button', { name: 'Play Palm Static' }))
      .toBeInTheDocument();
  });

  test("a song loaded after the post's first slice plays from a list that holds it", async () => {
    const seed = [item(1, 'audio', 'Midnight Arcade'), item(2, 'audio', 'Palm Static')];
    const tail = { ...item(3, 'audio', 'Chrome Heart'), postId: 1, userId: 103 };
    await renderGallery([post(1, seed, { imageCount: 3 })], [], {
      flags: { galleryLazyPostImages: true },
      answer: (path) => {
        if (path === 'hiddenPreferences.getHidden') return {};
        if (path === 'image.getInfinite') return { items: [tail] };
      },
    });
    nextSlide();
    nextSlide();
    await page.getByRole('button', { name: 'Play Chrome Heart' }).click();

    expect(useMusicPlayerStore.getState().current?.title).toBe('Chrome Heart');
    expect(useMusicPlayerStore.getState().listName).toBe('this post');
  });

  test("a tail that lands before the viewer's hidden preferences does not shorten the carousel", async () => {
    // The order the test above leaves to chance: the post's tail answers while the hidden
    // preferences are still loading. The tail is unfiltered until they load, so it must not count
    // yet — counting the seed alone made the second arrow wrap back to the first song.
    const seed = [item(1, 'audio', 'Midnight Arcade'), item(2, 'audio', 'Palm Static')];
    const tail = { ...item(3, 'audio', 'Chrome Heart'), postId: 1, userId: 103 };
    let releasePreferences!: (value: object) => void;
    const preferences = new Promise<object>((resolve) => (releasePreferences = resolve));
    let tailAnswered!: () => void;
    const tailSent = new Promise<void>((resolve) => (tailAnswered = resolve));
    await renderGallery([post(1, seed, { imageCount: 3 })], [], {
      flags: { galleryLazyPostImages: true },
      answer: (path) => {
        if (path === 'hiddenPreferences.getHidden') return preferences;
        if (path === 'image.getInfinite') {
          tailAnswered();
          return { items: [tail] };
        }
      },
    });
    await tailSent;
    // Let the answered tail reach the query cache and the carousel.
    await new Promise((resolve) => setTimeout(resolve, 50));

    nextSlide();
    nextSlide();
    releasePreferences({});
    await page.getByRole('button', { name: 'Play Chrome Heart' }).click();

    expect(useMusicPlayerStore.getState().current?.title).toBe('Chrome Heart');
  });

  test("the song's menu keeps the gallery's own moderation items", async () => {
    await renderGallery([post(1, [item(1, 'audio', 'Midnight Arcade')])]);
    await page.getByRole('button', { name: 'Song options' }).click();
    for (const name of ['Pin this post', 'Hide song from gallery', 'Hide post from gallery'])
      await expect.element(page.getByRole('menuitem', { name })).toBeInTheDocument();
  });
});
