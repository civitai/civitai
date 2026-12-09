import { beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { NEW_ARTICLE_FROM_FOLLOWING_TYPE } from '~/server/notifications/article.notifications';
import type { BareNotification } from '~/server/notifications/base.notifications';
import { offSiteReader, populateNotificationDetails } from '~/server/notifications/detail-fetchers';
import { getNotificationMessage } from '~/server/notifications/utils.notifications';

const PG = 1;
const R = 4;
const ALL = 31;
const author = { id: 7, username: 'author' };
const TITLE = 'A mature title';

// What `Article` holds now: 11 is rated R, 12 is PG, 13 was rated PG when written and is R now.
const articles = [
  { id: 11, title: TITLE, nsfwLevel: R, user: author },
  { id: 12, title: 'A PG title', nsfwLevel: PG, user: author },
  { id: 13, title: TITLE, nsfwLevel: R, user: author },
];

/** As the job writes it now: no title. `legacy` is a row written before, which carries one. */
const row = (
  articleId: number,
  articleNsfwLevel?: number,
  { legacy = false } = {}
): BareNotification => ({
  id: 1,
  type: NEW_ARTICLE_FROM_FOLLOWING_TYPE,
  details: {
    articleId,
    ...(legacy ? { articleTitle: articleId === 12 ? 'A PG title' : TITLE } : {}),
    username: 'author',
    articleCategory: null,
    ...(articleNsfwLevel === undefined ? {} : { articleNsfwLevel }),
  },
});

const reader = (browsingLevel?: number) =>
  ({ site: 'com', showSfwFace: true, browsingLevel } as const);

/** Every surface renders the same way: details enriched for the reader, then the message. */
async function render(n: BareNotification, r: Parameters<typeof populateNotificationDetails>[1]) {
  await populateNotificationDetails([n], r);
  return getNotificationMessage(n);
}

// Policy: civitai/civitai#12081.
describe('new-article-from-following, read at the reader’s browsing level', () => {
  beforeEach(() => {
    dbMock.dbRead.article.findMany.mockImplementation((async ({
      where,
    }: {
      where: { id: { in: number[] } };
    }) => articles.filter((a) => where.id.in.includes(a.id))) as never);
  });

  it('positive control: a reader whose level includes the article sees its title', async () => {
    const n = row(11, R);
    const prepared = await render(n, reader(ALL));
    expect(prepared?.message).toBe(`author published a new article: "${TITLE}"`);
    expect(n.details.articleTitle).toBe(TITLE);
    expect(n.details.articleHidden).toBeUndefined();
  });

  it('a reader whose level excludes the article is told it is hidden, and the title leaves the payload', async () => {
    const n = row(11, R);
    const prepared = await render(n, reader(PG));
    expect(prepared?.message).toBe(
      "author published a new article. It's hidden at your current browsing level."
    );
    expect(prepared?.url).toBe('/articles/11');
    expect(JSON.stringify(n.details)).not.toContain(TITLE);
    expect(n.details.articleHidden).toBe(true);
  });

  it('a row written before the title left the row loses it for a reader whose level excludes it', async () => {
    const n = row(11, R, { legacy: true });
    const prepared = await render(n, reader(PG));
    expect(prepared?.message).not.toContain(TITLE);
    expect(JSON.stringify(n.details)).not.toContain(TITLE);
  });

  it('a deleted article with no title anywhere is announced without one', async () => {
    const prepared = await render(row(99, PG), reader(PG));
    expect(prepared?.message).toBe('author published a new article.');
  });

  it('a PG article is named to a PG reader', async () => {
    const prepared = await render(row(12, PG), reader(PG));
    expect(prepared?.message).toBe('author published a new article: "A PG title"');
  });

  it('the article’s rating now decides, not the one stored when the row was written', async () => {
    const n = row(13, PG);
    await render(n, reader(PG));
    expect(n.details.articleHidden).toBe(true);
  });

  it('a deleted article falls back to the stored rating', async () => {
    const shown = row(99, PG);
    await render(shown, reader(PG));
    expect(shown.details.articleHidden).toBeUndefined();

    const hidden = row(98, R);
    await render(hidden, reader(PG));
    expect(hidden.details.articleHidden).toBe(true);
  });

  describe('fails closed', () => {
    it('a reader with no browsing level', async () => {
      const n = row(11, R);
      await render(n, reader(undefined));
      expect(JSON.stringify(n.details)).not.toContain(TITLE);
    });

    it('an article with no rating anywhere', async () => {
      const n = row(98);
      await render(n, reader(ALL));
      expect(n.details.articleHidden).toBe(true);
    });

    it('off-site with no saved level (push, email, digest)', async () => {
      const n = row(12, PG);
      await render(n, offSiteReader(null));
      expect(n.details.articleHidden).toBe(true);
    });
  });

  it('off-site, the recipient’s saved level decides', async () => {
    const forPg = row(11, R);
    const forAll = row(11, R);
    const offMature = row(11, R);
    const settings = { showNsfw: true, isModerator: false };
    expect(
      (await render(forPg, offSiteReader({ ...settings, browsingLevel: PG })))?.message
    ).not.toContain(TITLE);
    expect(
      (await render(forAll, offSiteReader({ ...settings, browsingLevel: ALL })))?.message
    ).toContain(TITLE);
    // Mature content switched off: the saved level no longer counts, as on the site.
    expect(
      (await render(offMature, offSiteReader({ ...settings, showNsfw: false, browsingLevel: ALL })))
        ?.message
    ).not.toContain(TITLE);
  });
});
