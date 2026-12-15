import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup } from 'vitest-browser-react';
import type * as Trpc from '~/utils/trpc';

// The home page's first block of cards hands `priority` to its first cards, which may be any of
// these. Each must pass it on to the AspectRatioImageCard that loads and shows the image: a card
// that drops it silently turns the home page's priority off for its content type.

vi.mock('~/utils/trpc', async (importOriginal) => {
  const { makeTrpcProxy } = await import('../../../test/trpcProxyStub');
  return { ...(await importOriginal<typeof Trpc>()), trpc: makeTrpcProxy() };
});
vi.mock('~/components/CardTemplates/AspectRatioImageCard', () => ({
  AspectRatioImageCard: ({ priority }: { priority?: boolean }) => (
    <div data-testid="image-card" data-priority={String(!!priority)} />
  ),
}));

import { ArticleCard } from '~/components/Cards/ArticleCard';
import { ImageCard } from '~/components/Cards/ImageCard';
import { PostCard } from '~/components/Cards/PostCard';
import { renderWithProviders } from '../../../test/component-setup';

const user = { id: 2, username: 'someone', image: null, deletedAt: null, cosmetics: [] };
const image = {
  id: 10,
  url: 'abc',
  type: 'image',
  name: 'cover.jpeg',
  metadata: null,
  nsfwLevel: 1,
  width: 450,
  height: 600,
  hash: null,
  user,
  stats: null,
  reactions: [],
};
const cards = {
  article: (priority?: boolean) => (
    <ArticleCard
      data={
        {
          id: 1,
          title: 'An article',
          coverImage: image,
          publishedAt: new Date('2026-01-01T00:00:00Z'),
          user,
          tags: [],
          status: 'Published',
          nsfwLevel: 1,
          isOfficial: false,
          stats: null,
        } as never
      }
      priority={priority}
    />
  ),
  post: (priority?: boolean) => (
    <PostCard
      data={
        {
          id: 3,
          title: 'A post',
          images: [image],
          imageCount: 1,
          user,
          stats: null,
          publishedAt: new Date('2026-01-01T00:00:00Z'),
        } as never
      }
      priority={priority}
    />
  ),
  image: (priority?: boolean) => <ImageCard data={image as never} priority={priority} />,
};

const imageCard = () => document.querySelector<HTMLElement>('[data-testid="image-card"]');

afterEach(() => cleanup());

describe.each(Object.keys(cards) as (keyof typeof cards)[])('%s card', (kind) => {
  test('passes priority on to its image card', async () => {
    renderWithProviders(cards[kind](true));
    await vi.waitFor(() => expect(imageCard()).not.toBeNull());
    expect(imageCard()!.dataset.priority).toBe('true');
  });

  test('passes none when it has none', async () => {
    renderWithProviders(cards[kind]());
    await vi.waitFor(() => expect(imageCard()).not.toBeNull());
    expect(imageCard()!.dataset.priority).toBe('false');
  });
});
