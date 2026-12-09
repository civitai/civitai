import { beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import {
  NEW_ARTICLE_FROM_FOLLOWING_TYPE,
  withArticleVisibility,
} from '~/server/notifications/article.notifications';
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

const IN_APP = { site: 'com', showSfwFace: true, browsingLevel: PG } as const;

/** In the app: details enriched once, then the list renders them at the viewer's current level. */
async function inApp(n: BareNotification) {
  await populateNotificationDetails([n], IN_APP);
  return (level: number) =>
    getNotificationMessage({ type: n.type, details: withArticleVisibility(n, level) });
}

/** Email, push and digest: enriched and rendered once, at the recipient's saved level. */
async function offSite(n: BareNotification, recipient: Parameters<typeof offSiteReader>[0]) {
  await populateNotificationDetails([n], offSiteReader(recipient));
  return getNotificationMessage(n);
}

const HIDDEN = "author published a new article. It's hidden at your current browsing level.";
const settings = { showNsfw: true, isModerator: false };

// Policy: civitai/civitai#12081; in the app the title is the viewer's level's to show.
describe('new-article-from-following, read at the reader’s browsing level', () => {
  beforeEach(() => {
    dbMock.dbRead.article.findMany.mockImplementation((async ({
      where,
    }: {
      where: { id: { in: number[] } };
    }) => articles.filter((a) => where.id.in.includes(a.id))) as never);
  });

  describe('in the app', () => {
    it('a reader whose level excludes the article still gets its title and rating', async () => {
      const n = row(11, R);
      await populateNotificationDetails([n], IN_APP);
      expect(n.details.articleTitle).toBe(TITLE);
      expect(n.details.articleNsfwLevel).toBe(R);
      expect(n.details.articleHidden).toBeUndefined();
    });

    it('the viewer’s current level shows or hides the title on the same notification', async () => {
      const at = await inApp(row(11, R));
      expect(at(PG)?.message).toBe(HIDDEN);
      expect(at(ALL)?.message).toBe(`author published a new article: "${TITLE}"`);
      expect(at(PG)?.url).toBe('/articles/11');
    });

    it('the article’s rating now decides, not the one stored when the row was written', async () => {
      const n = row(13, PG);
      const at = await inApp(n);
      expect(n.details.articleNsfwLevel).toBe(R);
      expect(at(PG)?.message).toBe(HIDDEN);
    });

    it('a deleted article falls back to the stored rating, and has no title to show', async () => {
      expect((await inApp(row(99, PG)))(PG)?.message).toBe('author published a new article.');
      expect((await inApp(row(98, R)))(PG)?.message).toBe(HIDDEN);
    });

    it('fails closed: an article with no rating anywhere is hidden at every level', async () => {
      expect((await inApp(row(98)))(ALL)?.message).toBe(HIDDEN);
    });
  });

  // Rendered once and never re-rendered, so the reader's saved level decides at send time.
  describe('off-site (push, email, digest)', () => {
    it('positive control: a recipient whose level includes the article gets its title', async () => {
      const n = row(11, R);
      expect((await offSite(n, { ...settings, browsingLevel: ALL }))?.message).toBe(
        `author published a new article: "${TITLE}"`
      );
    });

    it('a recipient whose level excludes the article gets no title anywhere in the payload', async () => {
      const n = row(11, R);
      const prepared = await offSite(n, { ...settings, browsingLevel: PG });
      expect(prepared?.message).toBe(HIDDEN);
      expect(JSON.stringify(n.details)).not.toContain(TITLE);
    });

    it('a row written before the title left the row loses it below the article’s level', async () => {
      const n = row(11, R, { legacy: true });
      await offSite(n, { ...settings, browsingLevel: PG });
      expect(JSON.stringify(n.details)).not.toContain(TITLE);
    });

    it('fails closed with no saved level', async () => {
      const n = row(12, PG);
      await offSite(n, null);
      expect(n.details.articleHidden).toBe(true);
    });

    it('mature content switched off: the saved level no longer counts, as on the site', async () => {
      const n = row(11, R);
      expect(
        (await offSite(n, { ...settings, showNsfw: false, browsingLevel: ALL }))?.message
      ).not.toContain(TITLE);
    });
  });
});
