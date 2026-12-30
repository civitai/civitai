import { sql } from '@civitai/db/kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { ARTICLE_CATEGORY_LOCK } from '@civitai/shared/article-category';
import type { Transaction } from 'kysely';
import { logToAxiom } from './axiom';
import { dbWrite } from './db';
import { insertModActivity } from './mod-activity';
import { syncSearchIndex } from './search-index';
import { usersByIds } from './users.service';

// A moderator's say over the category the text scan gave an article (`Article.systemCategoryId`, which the
// category filters and writer leaderboards read). The lock in `lockedProperties` is what stops a later
// scan from replacing it; who, when and what it replaced are in `ModActivity`.

const SET_ACTIVITY = 'setCategory';
const CLEAR_ACTIVITY = 'clearCategory';

type Category = { id: number; name: string };
type Result = { ok: true } | { ok: false; error: string };
/** `scanned`: the category from before the current override, kept when it is changed again. */
type SetDetails = { from: number | null; to: number; scanned: number | null };

export type ArticleCategory = {
  authorPicked: string[];
  current: Category | null;
  /** What the scan said. While overridden, what it had said before the override. */
  scanned: string | null;
  override: { by: string | null; at: Date | null } | null;
  options: Category[];
};

const categoryTags = (db: Transaction<DB> | typeof dbWrite) =>
  db
    .selectFrom('Tag as t')
    .innerJoin('TagsOnTags as tt', 'tt.toTagId', 't.id')
    .innerJoin('Tag as root', 'root.id', 'tt.fromTagId')
    .select(['t.id', 't.name', 't.adminOnly'])
    .where('root.name', '=', 'article category')
    .orderBy('t.name')
    .execute();

const lastSet = (db: Transaction<DB> | typeof dbWrite, articleId: number) =>
  db
    .selectFrom('ModActivity')
    .select(['userId', 'createdAt', 'details'])
    .where('entityType', '=', 'article')
    .where('entityId', '=', articleId)
    .where('activity', '=', SET_ACTIVITY)
    // Not `createdAt`: it is the transaction's start, so two moderators' changes can carry it out of order.
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();

const isLocked = (locks: string[] | null) => !!locks?.includes(ARTICLE_CATEGORY_LOCK);

/** From the primary, so the page shows a change as soon as it is made. */
export async function getArticleCategory(articleId: number): Promise<ArticleCategory | null> {
  const [article, tags, picks, last] = await Promise.all([
    dbWrite
      .selectFrom('Article')
      .select(['systemCategoryId', 'lockedProperties'])
      .where('id', '=', articleId)
      .executeTakeFirst(),
    categoryTags(dbWrite),
    dbWrite
      .selectFrom('TagsOnArticle')
      .select('tagId')
      .where('articleId', '=', articleId)
      .execute(),
    lastSet(dbWrite, articleId),
  ]);
  if (!article) return null;

  const byId = (id: number | null) => tags.find((t) => t.id === id) ?? null;
  const current = byId(article.systemCategoryId);
  const set = isLocked(article.lockedProperties) ? last : undefined;
  const picked = new Set(picks.map((p) => p.tagId));
  return {
    authorPicked: tags.filter((t) => picked.has(t.id)).map((t) => t.name),
    current: current && { id: current.id, name: current.name },
    scanned: (set ? byId((set.details as SetDetails).scanned) : current)?.name ?? null,
    override: isLocked(article.lockedProperties)
      ? {
          by: set?.userId
            ? (await usersByIds([set.userId])).get(set.userId)?.username ?? null
            : null,
          at: set?.createdAt ?? null,
        }
      : null,
    options: tags.filter((t) => !t.adminOnly).map(({ id, name }) => ({ id, name })),
  };
}

export const setArticleCategory = (input: {
  articleId: number;
  categoryId: number;
  userId: number;
}): Promise<Result> =>
  changeCategory(input.articleId, async (trx, article) => {
    const category = (await categoryTags(trx)).find((t) => t.id === input.categoryId);
    if (!category || category.adminOnly) throw new Error('Not an article category');
    const locked = isLocked(article.lockedProperties);
    if (locked && article.systemCategoryId === category.id)
      throw new Error(`Already set to ${category.name}`);

    const before = locked ? await lastSet(trx, input.articleId) : undefined;
    const details: SetDetails = {
      from: article.systemCategoryId,
      to: category.id,
      scanned: before ? (before.details as SetDetails).scanned : article.systemCategoryId,
    };
    await trx
      .updateTable('Article')
      .set({
        systemCategoryId: category.id,
        ...(locked
          ? {}
          : {
              lockedProperties: sql<
                string[]
              >`array_append(COALESCE("lockedProperties", '{}'), ${ARTICLE_CATEGORY_LOCK})`,
            }),
      })
      .where('id', '=', input.articleId)
      .execute();
    const activityId = await insertModActivity(
      {
        userId: input.userId,
        entityType: 'article',
        entityId: input.articleId,
        activity: SET_ACTIVITY,
        details,
      },
      trx
    );
    await recordCategoryLabel(trx, { ...input, category: category.name, activityId });
  });

/** Lifts the lock and puts back what the scan had said; the next scan is free to change it again. */
export const returnArticleCategoryToScan = (input: {
  articleId: number;
  userId: number;
}): Promise<Result> =>
  changeCategory(input.articleId, async (trx, article) => {
    if (!isLocked(article.lockedProperties)) throw new Error('No moderator has set this category');
    const scanned = ((await lastSet(trx, input.articleId))?.details as SetDetails | undefined)
      ?.scanned;
    // The category may have been removed since.
    const to = (await categoryTags(trx)).find((t) => t.id === scanned)?.id ?? null;
    await trx
      .updateTable('Article')
      .set({
        systemCategoryId: to,
        lockedProperties: sql<string[]>`array_remove("lockedProperties", ${ARTICLE_CATEGORY_LOCK})`,
      })
      .where('id', '=', input.articleId)
      .execute();
    await insertModActivity(
      {
        userId: input.userId,
        entityType: 'article',
        entityId: input.articleId,
        activity: CLEAR_ACTIVITY,
        details: { from: article.systemCategoryId, to },
      },
      trx
    );
  });

type LockedArticle = { systemCategoryId: number | null; lockedProperties: string[] | null };

/** Runs a change under the article's row lock; a refusal thrown inside rolls it back. */
async function changeCategory(
  articleId: number,
  change: (trx: Transaction<DB>, article: LockedArticle) => Promise<void>
): Promise<Result> {
  try {
    await dbWrite.transaction().execute(async (trx) => {
      const article = await trx
        .selectFrom('Article')
        .select(['systemCategoryId', 'lockedProperties'])
        .where('id', '=', articleId)
        .forUpdate()
        .executeTakeFirst();
      if (!article) throw new Error(`No article with id ${articleId}`);
      await change(trx, article);
    });
    // The search card shows the category.
    void syncSearchIndex({ entityType: 'article', entityId: articleId, action: 'update' });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * The override as a human label (docs/features/label-store.md). Last step of the transaction, under a
 * savepoint, so a label that fails never undoes the change. No article text goes in the snapshot.
 */
async function recordCategoryLabel(
  trx: Transaction<DB>,
  input: { articleId: number; userId: number; category: string; activityId: number }
) {
  await sql`SAVEPOINT article_category_label`.execute(trx);
  try {
    // Above the store's 2s lock_timeout, so one lock wait completes.
    await sql`SET LOCAL statement_timeout = 3000`.execute(trx);
    await sql`
      SELECT label_store.record_label(
        p_subject_type => 'article_text',
        p_subject_id => a."id"::text,
        p_content_hash => label_store.text_hash(concat_ws(E'\n\n', a."title", a."content")),
        p_family => 'article_category',
        p_question => 'article.category',
        p_value => ${input.category}::text,
        p_labeller_kind => 'moderator',
        p_source_ref => ${`ArticleCategory:${input.activityId}`}::text,
        p_labelled_at => now(),
        p_labeller_user_id => ${input.userId}::int,
        p_snapshot => '{}'::jsonb,
        p_owner_user_id => a."userId"
      )
      FROM "Article" a WHERE a."id" = ${input.articleId}::int
    `.execute(trx);
    await sql`RELEASE SAVEPOINT article_category_label`.execute(trx);
  } catch (error) {
    await sql`ROLLBACK TO SAVEPOINT article_category_label`.execute(trx);
    logToAxiom({
      type: 'error',
      name: 'article-category-label',
      message: 'article category override not recorded as a label',
      payload: { articleId: input.articleId, error: String(error) },
    });
  }
}
