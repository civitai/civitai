import type { PGlite } from '@electric-sql/pglite';
import { applyLabelStore } from '@civitai/shared/label-store-harness';
import { Kysely } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { freshPglite } from '../../../test/pglite';
import { pgliteDialect } from './abuse-detection-pglite.harness';

const { dbHandle } = vi.hoisted(() => ({ dbHandle: { current: null as unknown } }));

vi.mock('../db', () => ({
  get dbRead() {
    if (!dbHandle.current) throw new Error('the pglite client was not installed for this test');
    return dbHandle.current;
  },
  get dbWrite() {
    if (!dbHandle.current) throw new Error('the pglite client was not installed for this test');
    return dbHandle.current;
  },
}));

vi.mock('../search-index', () => ({ syncSearchIndex: vi.fn() }));

const { syncSearchIndex } = await import('../search-index');
const { getArticleCategory, returnArticleCategoryToScan, setArticleCategory } = await import(
  '../article-category'
);
const { actions } = await import('../../../routes/retool/article-lookup/+page.server');

const SCHEMA = `
CREATE TABLE "Image" ("id" INTEGER PRIMARY KEY, "url" TEXT, "userId" INTEGER, "needsReview" TEXT, "blockedFor" TEXT);
CREATE TABLE "User" (
  "id" INTEGER PRIMARY KEY, "username" TEXT, "bannedAt" TIMESTAMP(3), "muted" BOOLEAN DEFAULT false,
  "deletedAt" TIMESTAMP(3), "isModerator" BOOLEAN
);
CREATE TABLE "Tag" ("id" INTEGER PRIMARY KEY, "name" TEXT NOT NULL, "adminOnly" BOOLEAN NOT NULL DEFAULT false);
CREATE TABLE "TagsOnTags" ("fromTagId" INTEGER NOT NULL, "toTagId" INTEGER NOT NULL);
CREATE TABLE "Article" (
  "id" INTEGER PRIMARY KEY, "userId" INTEGER NOT NULL, "title" TEXT NOT NULL, "content" TEXT NOT NULL,
  "systemCategoryId" INTEGER REFERENCES "Tag"("id") ON DELETE SET NULL,
  "lockedProperties" TEXT[] DEFAULT '{}'
);
CREATE TABLE "TagsOnArticle" ("articleId" INTEGER NOT NULL, "tagId" INTEGER NOT NULL);
CREATE TABLE "ModActivity" (
  id SERIAL PRIMARY KEY, "userId" INTEGER, "entityType" TEXT, "entityId" INTEGER,
  activity TEXT NOT NULL, details JSONB, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now()
);
`;

const MODERATOR = 3;
const OTHER_MODERATOR = 4;
const ARTICLE = 50;
const [ROOT, STORY, EVENT, GUIDE, STAFF_ONLY, NOT_A_CATEGORY] = [100, 1, 2, 3, 4, 5];

let db: PGlite;

beforeEach(async () => {
  vi.mocked(syncSearchIndex).mockReset();
  db = await freshPglite();
  await db.exec(SCHEMA);
  await db.exec(`
    INSERT INTO "User" (id, username) VALUES (7, 'author'), (${MODERATOR}, 'mod-a'), (${OTHER_MODERATOR}, 'mod-b');
    INSERT INTO "Tag" VALUES (${ROOT}, 'article category', false), (${STORY}, 'story', false),
      (${EVENT}, 'event', false), (${GUIDE}, 'guide', false), (${STAFF_ONLY}, 'staff', true),
      (${NOT_A_CATEGORY}, 'anime', false);
    INSERT INTO "TagsOnTags" VALUES (${ROOT}, ${STORY}), (${ROOT}, ${EVENT}), (${ROOT}, ${GUIDE}),
      (${ROOT}, ${STAFF_ONLY});
    INSERT INTO "Article" VALUES (${ARTICLE}, 7, 'Title', 'Body', ${EVENT}, '{userNsfwLevel}');
    INSERT INTO "TagsOnArticle" VALUES (${ARTICLE}, ${STORY}), (${ARTICLE}, ${NOT_A_CATEGORY});
    INSERT INTO "Article" VALUES (${ARTICLE + 1}, 7, 'Other', 'Body', ${STORY}, '{}');
  `);
  await applyLabelStore(db);
  dbHandle.current = new Kysely({ dialect: pgliteDialect(db) });
});

afterEach(async () => {
  dbHandle.current = null;
  await db.close();
});

const stored = async () =>
  (
    await db.query<{ category: number | null; locks: string[] }>(
      `SELECT "systemCategoryId" AS category, "lockedProperties" AS locks FROM "Article" WHERE id = ${ARTICLE}`
    )
  ).rows[0];
const activity = async () =>
  (
    await db.query<{ userId: number; activity: string; details: object }>(
      `SELECT "userId", activity, details FROM "ModActivity" ORDER BY id`
    )
  ).rows;
const labels = async () =>
  (
    await db.query<{ question: string; value: string; subjectId: string }>(
      `SELECT l.question, l.value, s."subjectId" FROM label_store.label l
       JOIN label_store.subject s ON s.id = l."subjectId" ORDER BY l.id`
    )
  ).rows;

const set = (categoryId: number, userId = MODERATOR) =>
  setArticleCategory({ articleId: ARTICLE, categoryId, userId });
const undo = () => returnArticleCategoryToScan({ articleId: ARTICLE, userId: MODERATOR });

describe('setting an article category', () => {
  it('changes it, locks it, and records who changed it from what to what', async () => {
    expect(await set(STORY)).toEqual({ ok: true });

    expect(await stored()).toEqual({
      category: STORY,
      locks: ['userNsfwLevel', 'systemCategoryId'],
    });
    expect(await activity()).toEqual([
      {
        userId: MODERATOR,
        activity: 'setCategory',
        details: { from: EVENT, to: STORY, scanned: EVENT },
      },
    ]);
    expect(await labels()).toEqual([
      { question: 'article.category', value: 'story', subjectId: String(ARTICLE) },
    ]);
  });

  it('can pin the category the scan already gave', async () => {
    expect(await set(EVENT)).toEqual({ ok: true });
    expect((await stored()).locks).toContain('systemCategoryId');
  });

  it('works on an article whose stored locks are null', async () => {
    await db.exec(`UPDATE "Article" SET "lockedProperties" = NULL`);
    expect(await set(STORY)).toEqual({ ok: true });
    expect((await stored()).locks).toEqual(['systemCategoryId']);
  });

  it('still changes the category when the label cannot be saved', async () => {
    await db.exec(`DROP SCHEMA label_store CASCADE`);
    expect(await set(STORY)).toEqual({ ok: true });
    expect((await stored()).category).toBe(STORY);
    expect(await activity()).toHaveLength(1);
  });

  it.each([
    ['a tag that is not a category', NOT_A_CATEGORY],
    ['a staff-only category', STAFF_ONLY],
    ['a tag that does not exist', 999],
  ])('refuses %s and changes nothing', async (_, tagId) => {
    expect(await set(tagId)).toEqual({ ok: false, error: 'Not an article category' });
    expect(await stored()).toEqual({ category: EVENT, locks: ['userNsfwLevel'] });
    expect(await activity()).toEqual([]);
  });

  it('refuses the category it is already set to', async () => {
    await set(STORY);
    expect(await set(STORY)).toEqual({ ok: false, error: 'Already set to story' });
    expect(await activity()).toHaveLength(1);
  });

  it('refuses an article that does not exist', async () => {
    expect(
      await setArticleCategory({ articleId: 404, categoryId: STORY, userId: MODERATOR })
    ).toEqual({ ok: false, error: 'No article with id 404' });
  });
});

describe('returning an article to its scanned category', () => {
  it('restores the category from before the first change, and only lifts its own lock', async () => {
    await set(STORY);
    await set(GUIDE, OTHER_MODERATOR);
    await db.exec(`INSERT INTO "ModActivity" ("userId", "entityType", "entityId", activity)
      VALUES (${MODERATOR}, 'article', ${ARTICLE}, 'setNsfwLevel')`);

    expect(await undo()).toEqual({ ok: true });

    expect(await stored()).toEqual({ category: EVENT, locks: ['userNsfwLevel'] });
    expect((await activity()).at(-1)).toEqual({
      userId: MODERATOR,
      activity: 'clearCategory',
      details: { from: GUIDE, to: EVENT },
    });
  });

  it('starts over after a return: a later scan is what the next override goes back to', async () => {
    await set(STORY);
    await undo();
    await db.exec(`UPDATE "Article" SET "systemCategoryId" = ${GUIDE} WHERE id = ${ARTICLE}`);
    expect(await getArticleCategory(ARTICLE)).toMatchObject({ scanned: 'guide', override: null });

    await set(STORY);
    await setArticleCategory({ articleId: ARTICLE + 1, categoryId: EVENT, userId: MODERATOR });
    await undo();
    expect((await stored()).category).toBe(GUIDE);
  });

  it('leaves the article without a category when the scanned one is gone', async () => {
    await set(STORY);
    await db.exec(`DELETE FROM "Tag" WHERE id = ${EVENT}`);
    expect(await undo()).toEqual({ ok: true });
    expect((await stored()).category).toBeNull();
  });

  it('refuses when no moderator set the category', async () => {
    expect(await undo()).toEqual({ ok: false, error: 'No moderator has set this category' });
    expect(await activity()).toEqual([]);
  });
});

it('updates the search card after a change and after a return, not after a refusal', async () => {
  await undo();
  expect(syncSearchIndex).not.toHaveBeenCalled();
  await set(STORY);
  await undo();
  const update = [{ entityType: 'article', entityId: ARTICLE, action: 'update' }];
  expect(vi.mocked(syncSearchIndex).mock.calls).toEqual([update, update]);
});

describe('what the lookup shows', () => {
  it("shows the author's pick beside the scanned category", async () => {
    expect(await getArticleCategory(ARTICLE)).toEqual({
      authorPicked: ['story'],
      current: { id: EVENT, name: 'event' },
      scanned: 'event',
      override: null,
      options: [
        { id: EVENT, name: 'event' },
        { id: GUIDE, name: 'guide' },
        { id: STORY, name: 'story' },
      ],
    });
  });

  it('credits the change written last when an earlier transaction commits after a later one', async () => {
    await set(STORY);
    await set(GUIDE, OTHER_MODERATOR);
    await db.exec(`UPDATE "ModActivity" SET "createdAt" = now() - interval '1 minute'
      WHERE "userId" = ${OTHER_MODERATOR}`);
    expect((await getArticleCategory(ARTICLE))?.override?.by).toBe('mod-b');
  });

  it('shows who last set it, and what the scan had said', async () => {
    await set(STORY);
    await set(GUIDE, OTHER_MODERATOR);
    expect(await getArticleCategory(ARTICLE)).toMatchObject({
      current: { id: GUIDE, name: 'guide' },
      scanned: 'event',
      override: { by: 'mod-b', at: expect.any(Date) },
    });
  });
});

describe('the page actions', () => {
  const run = (action: 'setCategory' | 'clearCategory', grants: Record<string, true>) => {
    const body = new FormData();
    body.set('articleId', String(ARTICLE));
    body.set('categoryId', String(STORY));
    return actions[action]({
      request: new Request('http://localhost', { method: 'POST', body }),
      locals: { user: { id: MODERATOR }, grants },
    } as never);
  };

  it.each(['setCategory', 'clearCategory'] as const)(
    '%s is refused without the permission',
    async (action) => {
      await set(GUIDE);
      const before = await stored();
      expect(await run(action, {})).toMatchObject({ status: 403 });
      expect(await stored()).toEqual(before);
    }
  );

  it('sets the category with the permission', async () => {
    expect(await run('setCategory', { 'article.category.override': true })).toEqual({
      success: true,
    });
    expect((await stored()).category).toBe(STORY);
  });
});
