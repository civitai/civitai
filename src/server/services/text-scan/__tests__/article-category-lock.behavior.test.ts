import { PGlite } from '@electric-sql/pglite';
import { ARTICLE_CATEGORY_LOCK } from '@civitai/shared/article-category';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { ARTICLES_SEARCH_INDEX } from '~/server/common/constants';
import { SearchIndexUpdate } from '~/server/search-index/SearchIndexUpdate';
import { getTextScanProfile } from '~/server/services/text-scan/profiles';
import '~/server/services/text-scan/profiles/article.profile';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const STORY = 1;
const EVENT = 2;
const OVERRIDDEN = 10;
const SCANNED = 11;
const NULL_LOCKS = 12;

let pg: PGlite;
const queueUpdate = vi.spyOn(SearchIndexUpdate, 'queueUpdate');

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(
    `CREATE TABLE "Article" (id int PRIMARY KEY, "systemCategoryId" int, "lockedProperties" text[])`
  );
});
afterAll(() => pg.close());

beforeEach(async () => {
  queueUpdate.mockReset().mockResolvedValue(true);
  await pg.exec(`
    DELETE FROM "Article";
    INSERT INTO "Article" VALUES
      (${OVERRIDDEN}, ${STORY}, '{userNsfwLevel,${ARTICLE_CATEGORY_LOCK}}'),
      (${SCANNED}, ${STORY}, '{userNsfwLevel}'),
      (${NULL_LOCKS}, ${STORY}, NULL);
  `);
  dbMock.dbWrite.$executeRaw.mockImplementation((async (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => {
    const text = strings.reduce((sql, part, i) => `${sql}$${i}${part}`);
    return (await pg.query(text, values)).affectedRows ?? 0;
  }) as never);
});

const scanWrites = (articleId: number, tagId: number | null) =>
  getTextScanProfile('Article')!.category!.write(articleId, tagId);
const category = async (articleId: number) =>
  (
    await pg.query<{ c: number | null }>(
      `SELECT "systemCategoryId" AS c FROM "Article" WHERE id = ${articleId}`
    )
  ).rows[0].c;

it.each([EVENT, null])(
  'a scan answering %s leaves the category a moderator set',
  async (answer) => {
    await scanWrites(OVERRIDDEN, answer);
    expect(await category(OVERRIDDEN)).toBe(STORY);
  }
);

it.each([SCANNED, NULL_LOCKS])(
  'a scan still sets and clears the category of article %i, which has no category lock',
  async (articleId) => {
    await scanWrites(articleId, EVENT);
    expect(await category(articleId)).toBe(EVENT);
    await scanWrites(articleId, null);
    expect(await category(articleId)).toBeNull();
  }
);

it('a scan that changes the category requeues the search document, whose card shows it', async () => {
  await scanWrites(SCANNED, EVENT);
  expect(queueUpdate.mock.calls).toEqual([
    [{ indexName: ARTICLES_SEARCH_INDEX, items: [{ id: SCANNED, action: 'Update' }] }],
  ]);
});

it.each([
  ['repeats the category', SCANNED, STORY],
  ['meets a category lock', OVERRIDDEN, EVENT],
])('a scan that %s requeues nothing', async (_, articleId, answer) => {
  await scanWrites(articleId, answer);
  expect(queueUpdate).not.toHaveBeenCalled();
});

it('a failed requeue does not fail the scan', async () => {
  queueUpdate.mockRejectedValue(new Error('redis down'));
  await expect(scanWrites(SCANNED, EVENT)).resolves.toBeUndefined();
  expect(await category(SCANNED)).toBe(EVENT);
});
