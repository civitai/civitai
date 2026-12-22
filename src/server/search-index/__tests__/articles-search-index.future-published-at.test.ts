import { describe, expect, it, vi } from 'vitest';

vi.mock('~/server/meilisearch/client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  updateDocs: vi.fn(),
}));

import { transformData } from '~/server/search-index/articles.search-index';

type Input = Parameters<typeof transformData>[0];

const createdAt = new Date('2024-08-25T06:47:18.882Z');
const article = (publishedAt: Date | null) =>
  ({
    id: 6945,
    nsfwLevel: 1,
    content: '<p>Hi</p>',
    tags: [],
    stats: null,
    createdAt,
    publishedAt,
    user: { id: 7, username: 'author', image: null, profilePicture: null },
    coverImage: {
      id: 10,
      url: 'key-10',
      nsfwLevel: 1,
      ingestion: 'Scanned',
      needsReview: null,
      modelRestricted: false,
      meta: null,
      tags: [],
    },
    bannerImage: null,
  } as unknown as Input['articles'][number]);

describe('articles search index publishedAt', () => {
  it('indexes a future publishedAt as the creation date, so it cannot pin to the top of Newest', async () => {
    const { records } = await transformData({
      articles: [article(new Date(Date.now() + 365 * 24 * 60 * 60 * 1000))],
      cosmetics: {},
    });
    expect(records[0]?.publishedAt).toEqual(createdAt);
  });

  it('leaves a past publishedAt as it is', async () => {
    const publishedAt = new Date('2025-01-02T03:04:05.000Z');
    const { records } = await transformData({ articles: [article(publishedAt)], cosmetics: {} });
    expect(records[0]?.publishedAt).toEqual(publishedAt);
  });
});
