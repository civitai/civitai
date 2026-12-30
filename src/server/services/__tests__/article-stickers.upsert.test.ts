import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type * as DbLagHelpers from '~/server/db/db-lag-helpers';
import type * as Caches from '~/server/redis/caches';

const { dbRead, dbWrite } = dbMock;
vi.mock('~/server/db/db-lag-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof DbLagHelpers>()),
  preventReplicationLag: vi.fn(async () => undefined),
  getDbWithoutLag: vi.fn(async () => dbRead),
}));
vi.mock('~/server/redis/caches', async (importOriginal) => {
  const actual = await importOriginal<typeof Caches>();
  return {
    ...actual,
    userArticleCountCache: {
      ...actual.userArticleCountCache,
      refresh: vi.fn(async () => undefined),
    },
  };
});

import { upsertArticle } from '~/server/services/article.service';
import { articleContentSchema } from '~/server/schema/article.schema';

const ARTICLE_ID = 21;
const OWNER_ID = 7;
const MODERATOR_ID = 9;
const sticker = (id: number | string) =>
  `<span data-id="${id}" data-label="wave" data-type="sticker"></span>`;
const ORNAMENT = { event: 'treefarm2026', ornament: true };

/** Stickers each user holds; the query's own `where` picks from them. */
let held: { userId: number; cosmeticId: number; data?: object }[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  held = [];
  const row = {
    id: ARTICLE_ID,
    title: 'Stored title',
    cover: null,
    coverId: null,
    userId: OWNER_ID,
    publishedAt: null,
    status: 'Draft',
    nsfwLevel: 1,
    userNsfwLevel: 1,
    moderatorNsfwLevel: null,
    lockedProperties: [],
    metadata: {},
    content: `<p>stored ${sticker(1)}</p>`,
  };
  dbWrite.article.findUnique.mockResolvedValue(row);
  dbRead.article.findUnique.mockResolvedValue(row);
  dbWrite.article.findFirst.mockResolvedValue(row);
  dbWrite.article.update.mockResolvedValue({ id: ARTICLE_ID, userId: OWNER_ID, tags: [] });
  dbWrite.imageConnection.findMany.mockResolvedValue([]);
  dbWrite.image.findMany.mockResolvedValue([]);
  dbRead.image.findMany.mockResolvedValue([]);
  dbRead.cosmetic.findMany.mockResolvedValue([{ name: 'Wave' }]);
  dbWrite.userCosmetic.findMany.mockImplementation((async ({
    where,
  }: {
    where: { userId: number; cosmeticId: { in: number[] } };
  }) =>
    held
      .filter((h) => h.userId === where.userId && where.cosmeticId.in.includes(h.cosmeticId))
      .map(({ cosmeticId, data = {} }) => ({ cosmeticId, cosmetic: { data } }))) as never);
});

const save = (content: string, input: Record<string, unknown> = {}) =>
  upsertArticle({
    id: ARTICLE_ID,
    userId: OWNER_ID,
    title: 'A title',
    content: articleContentSchema.parse(content),
    status: 'Draft',
    ...input,
  } as never);
const savedContent = () => dbWrite.article.update.mock.calls[0]?.[0].data.content;

describe('stickers in an article', () => {
  it('saves a sticker its author owns, and spends no use', async () => {
    held = [{ userId: OWNER_ID, cosmeticId: 2 }];

    await save(`<p>hi ${sticker(2)}</p>`);

    expect(savedContent()).toContain('data-id="2"');
    expect(dbWrite.userCosmetic.update).not.toHaveBeenCalled();
  });

  it('refuses a sticker its author does not own, on an update and on a new article', async () => {
    held = [{ userId: MODERATOR_ID, cosmeticId: 2 }];

    await expect(save(`<p>${sticker(2)}</p>`)).rejects.toThrow(
      "The article's author doesn't own these stickers: Wave. Remove them"
    );
    await expect(save(`<p>${sticker(2)}</p>`, { id: undefined })).rejects.toThrow(
      "The article's author doesn't own these stickers: Wave. Remove them"
    );

    expect(dbWrite.article.update).not.toHaveBeenCalled();
    expect(dbWrite.article.create).not.toHaveBeenCalled();
  });

  it('keeps a sticker the article already has, for its author and for a moderator', async () => {
    await save(`<p>edited ${sticker(1)}</p>`);
    expect(savedContent()).toContain('data-id="1"');

    await save(`<p>edited ${sticker(1)}</p>`, { userId: MODERATOR_ID, isModerator: true });
    expect(dbWrite.article.update).toHaveBeenCalledTimes(2);
  });

  it("checks the author's stickers, not the moderator's, when a moderator adds one", async () => {
    const asModerator = { userId: MODERATOR_ID, isModerator: true };
    held = [{ userId: MODERATOR_ID, cosmeticId: 2 }];
    await expect(save(`<p>${sticker(2)}</p>`, asModerator)).rejects.toThrow("author doesn't own");

    held = [{ userId: OWNER_ID, cosmeticId: 2 }];
    await save(`<p>${sticker(2)}</p>`, asModerator);
    expect(savedContent()).toContain('data-id="2"');
  });

  it('refuses a Tree Farm ornament', async () => {
    held = [{ userId: OWNER_ID, cosmeticId: 3, data: ORNAMENT }];

    await expect(save(`<p>${sticker(3)}</p>`)).rejects.toThrow('Ornaments');
  });
});
