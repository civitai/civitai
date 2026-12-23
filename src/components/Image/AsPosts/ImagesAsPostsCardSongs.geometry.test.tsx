import { page } from 'vitest/browser';
import { beforeEach, describe, expect, test } from 'vitest';
import { renderAtViewport } from '../../../../test/geometry-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';
import { BrowsingLevelProvider } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { SignedOutSessionProvider } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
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
const renderGallery = (posts: ImagesAsPostModel[], unrendered: ImagesAsPostModel[] = []) =>
  renderAtViewport(
    <ScriptedTrpcNetwork answer={() => undefined}>
      <SignedOutSessionProvider>
        <FeatureFlagsProvider flags={{} as FeatureAccess}>
          <BrowsingLevelProvider>
            <ImagesAsPostsInfiniteProvider
              value={{
                source: { kind: 'model', model: { id: 1, user: { id: MODEL_OWNER } } as never },
                filters: { modelId: 1, modelVersionId: 2 },
                modelVersions: [],
                showModerationOptions: true,
              }}
            >
              <FeedSongListProvider
                name="ACE-Step"
                images={[...posts, ...unrendered].flatMap((p) => p.images)}
              >
                {posts.map((data) => (
                  <div key={data.postId} data-testid={`post-${data.postId}`} style={{ width: 320 }}>
                    <ImagesAsPostsCard data={data} width={320} height={450} />
                  </div>
                ))}
              </FeedSongListProvider>
            </ImagesAsPostsInfiniteProvider>
          </BrowsingLevelProvider>
        </FeatureFlagsProvider>
      </SignedOutSessionProvider>
    </ScriptedTrpcNetwork>
  );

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
    for (const arrow of card.querySelectorAll('button.right-3, button.left-3'))
      expect(arrow.getBoundingClientRect().bottom).toBeLessThan(box.top);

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

  test("the song's menu keeps the gallery's own moderation items", async () => {
    await renderGallery([post(1, [item(1, 'audio', 'Midnight Arcade')])]);
    await page.getByRole('button', { name: 'Song options' }).click();
    for (const name of ['Pin this post', 'Hide song from gallery', 'Hide post from gallery'])
      await expect.element(page.getByRole('menuitem', { name })).toBeInTheDocument();
  });
});
