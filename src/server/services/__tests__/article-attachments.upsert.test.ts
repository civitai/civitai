import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbLagHelpers from '~/server/db/db-lag-helpers';
import type * as RedisCaches from '~/server/redis/caches';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { envMock } from '~/__tests__/mocks/env.mock';

vi.mock('~/server/db/db-lag-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof DbLagHelpers>()),
  preventReplicationLag: vi.fn(async () => undefined),
  getDbWithoutLag: vi.fn(async () => dbMock.dbRead),
}));
vi.mock('~/server/redis/caches', async (importOriginal) => {
  const actual = await importOriginal<typeof RedisCaches>();
  return {
    ...actual,
    userArticleCountCache: {
      ...actual.userArticleCountCache,
      refresh: vi.fn(async () => undefined),
    },
  };
});

import { upsertArticle } from '~/server/services/article.service';
import { ArticleStatus } from '~/shared/utils/prisma/enums';

const ARTICLE_ID = 21;
const AUTHOR = 7;
const STORAGE = 'https://storage.example.com/uploads';
const OWN = `${STORAGE}/default/${AUTHOR}/notes.pdf`;

const attachment = (url: string, id?: number) => ({
  ...(id && { id }),
  name: 'n.pdf',
  url,
  sizeKB: 1,
});
const upsert = (attachments: ReturnType<typeof attachment>[], id?: number) =>
  upsertArticle({
    ...(id && { id }),
    userId: AUTHOR,
    title: 'A title',
    content: 'Some content',
    attachments,
  } as never);
const created = () =>
  dbMock.dbWrite.file.createMany.mock.calls.map(([args]) =>
    (args as { data: { url: string }[] }).data.map((f) => f.url)
  );

beforeEach(() => {
  vi.clearAllMocks();
  envMock.set({ S3_UPLOAD_ENDPOINT: 'https://storage.example.com', S3_UPLOAD_BUCKET: 'uploads' });
  const row = {
    id: ARTICLE_ID,
    title: 'Stored title',
    userId: AUTHOR,
    publishedAt: null,
    status: ArticleStatus.Draft,
    nsfwLevel: 1,
    userNsfwLevel: 1,
    moderatorNsfwLevel: null,
    lockedProperties: [],
    metadata: {},
    content: 'stored content',
  };
  dbMock.dbWrite.article.findUnique.mockResolvedValue(row as never);
  dbMock.dbRead.article.findUnique.mockResolvedValue(row as never);
  dbMock.dbWrite.article.findFirst.mockResolvedValue(row as never);
  dbMock.dbWrite.article.update.mockResolvedValue({ ...row, tags: [] } as never);
  dbMock.dbWrite.article.create.mockResolvedValue({ ...row, content: '' } as never);
  dbMock.dbWrite.imageConnection.findMany.mockResolvedValue([]);
});

describe('upsertArticle attachments', () => {
  it.each([
    ['another host', `https://elsewhere.example.com/uploads/default/${AUTHOR}/notes.pdf`],
    ["another user's upload", `${STORAGE}/default/8/notes.pdf`],
    ["the author's own model upload", `${STORAGE}/model/${AUTHOR}/weights.safetensors`],
  ])('refuses a new attachment at %s, on create and on update', async (_, url) => {
    await expect(upsert([attachment(url)])).rejects.toThrow(/matched to your account/);
    await expect(upsert([attachment(url)], ARTICLE_ID)).rejects.toThrow(/matched to your account/);
    expect(created()).toEqual([]);
  });

  it("adds the author's own upload, and keeps an existing attachment whatever its url", async () => {
    await upsert([attachment(OWN)]);
    await upsert(
      [attachment('https://legacy.example.com/7/default/old.pdf', 5), attachment(OWN)],
      ARTICLE_ID
    );
    expect(created()).toEqual([[OWN], [OWN]]);
  });
});
