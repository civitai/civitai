import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * `generationDataRequiresLogin` on the article reads: while it is on, a signed-out viewer gets the
 * cover and banner images without their `meta` (prompt, settings). Off, or signed in, unchanged.
 * The news list is edge-cached for every caller, so there the covers lose `meta` for everyone
 * while the flag is on.
 */

const { mockGetArticleById, mockGetArticles, mockGetCivitaiNews } = vi.hoisted(() => ({
  mockGetArticleById: vi.fn(),
  mockGetArticles: vi.fn(),
  mockGetCivitaiNews: vi.fn(),
}));

vi.mock('~/server/services/article.service', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getArticleById: mockGetArticleById,
  getArticles: mockGetArticles,
  getCivitaiNews: mockGetCivitaiNews,
}));
vi.mock('~/server/services/cosmetic.service', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getEventDecorationsForEntity: async () => ({}),
}));

import { articleRouter } from '../article.router';

const META = { prompt: 'a lighthouse at dusk', seed: 42 };
const cover = () => ({ id: 1, url: 'cover', nsfwLevel: 1, meta: { ...META } });
const banner = () => ({ id: 2, url: 'banner', nsfwLevel: 1, meta: { ...META } });
const member = { id: 2, isModerator: false, tier: 'free', muted: false, bannedAt: null };

function caller(user: unknown, flagOn: boolean) {
  return articleRouter.createCaller({
    acceptableOrigin: true,
    user,
    apiKeyId: null,
    tokenScope: TokenScope.Full,
    req: { headers: {} } as never,
    res: { setHeader: () => undefined } as never,
    cache: { browserTTL: 0, edgeTTL: 0, staleWhileRevalidate: 0, canCache: true, skip: false },
    features: (flagOn ? { generationDataRequiresLogin: true } : {}) as never,
    track: undefined,
  } as never);
}

beforeEach(() => {
  mockGetArticleById.mockReset().mockImplementation(async () => ({
    id: 7,
    userId: 42,
    nsfwLevel: 1,
    content: '<p>body</p>',
    contentImages: [],
    coverImage: cover(),
    bannerImage: banner(),
  }));
  mockGetArticles.mockReset().mockImplementation(async () => ({
    nextCursor: undefined,
    items: [{ id: 7, coverImage: cover() }],
  }));
  mockGetCivitaiNews.mockReset().mockImplementation(async () => ({
    articles: [{ id: 8, coverImage: cover() }],
    pressMentions: [],
  }));
});

const cases = [
  ['ON, signed out', undefined, true, null],
  ['OFF, signed out', undefined, false, META],
  ['ON, signed in', member, true, META],
  ['OFF, signed in', member, false, META],
] as const;

describe('article reads with generationDataRequiresLogin', () => {
  it.each(cases)('getById, %s', async (_l, user, flagOn, meta) => {
    const article = await caller(user, flagOn).getById({ id: 7 });
    expect(article.coverImage?.meta).toEqual(meta);
    expect(article.bannerImage?.meta).toEqual(meta);
    // Nothing else on the image changes.
    expect(article.coverImage?.url).toBe('cover');
  });

  it.each(cases)('getInfinite, %s', async (_l, user, flagOn, meta) => {
    const { items } = await caller(user, flagOn).getInfinite({} as never);
    expect(items[0].coverImage?.meta).toEqual(meta);
  });

  it.each([
    ['ON, signed out', undefined, true, null],
    ['ON, signed in', member, true, null],
    ['OFF, signed out', undefined, false, META],
    ['OFF, signed in', member, false, META],
  ] as const)(
    'getCivitaiNews, %s (the same answer for every caller)',
    async (_l, user, flagOn, meta) => {
      const news = await caller(user, flagOn).getCivitaiNews();
      expect(news.articles[0].coverImage?.meta).toEqual(meta);
    }
  );
});
