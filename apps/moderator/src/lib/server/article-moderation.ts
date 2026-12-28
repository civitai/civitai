import { randomUUID } from 'node:crypto';
import { sql } from '@civitai/db/kysely';
import { NotificationCategory } from '@civitai/notifications';
import { REDIS_KEYS } from '@civitai/redis';
import { articleModerationFloorText } from '@civitai/shared/rated-entity-sql';
import { dbWrite } from './db';
import { bustCachedObject } from './cache';
import { getClickhouse } from './clickhouse';
import { queueImageDeletes } from '@civitai/db-queries/content-deletion';
import { articleImageLevelText } from '@civitai/db-queries/article-nsfw-level';
import { keptHiddenSqlText } from '@civitai/db-queries/pending-deletes';
import { syncSearchIndex } from './search-index';
import { insertModActivity } from './mod-activity';
import { getNotifications } from './notifications';
import {
  ArticleStatus,
  canRestoreArticle,
  restoreStatus,
  type ArticleMetadata,
} from '$lib/articles';
import type { ArticleUnpublishReason } from '$lib/article-unpublish-reasons';

type ModerateResult = { ok: true } | { ok: false; error: string };

const UNPUBLISHED: ArticleStatus[] = [
  ArticleStatus.Unpublished,
  ArticleStatus.UnpublishedViolation,
];

export async function moderateArticle(
  input:
    | { action: 'restore' | 'delete'; articleId: number; userId: number }
    | {
        action: 'unpublish';
        articleId: number;
        userId: number;
        reason: ArticleUnpublishReason;
        /** Shown to the author for `other`; an internal note for every other reason, as on the site. */
        customMessage: string | null;
      }
): Promise<ModerateResult> {
  try {
    if (input.action === 'restore') await restoreArticle(input.articleId);
    else if (input.action === 'unpublish')
      await unpublishArticle(input.articleId, input.userId, input.reason, input.customMessage);
    else await deleteArticle(input.articleId, input.userId);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  // An unpublished article leaves search, as the main app's `unpublishArticleById` takes it out.
  void syncSearchIndex({
    entityType: 'article',
    entityId: input.articleId,
    action: input.action === 'restore' ? 'update' : 'delete',
  });

  if (input.action === 'delete') void recordArticleEvent('Delete', input.articleId, input.userId);
  if (input.action === 'unpublish')
    void recordArticleEvent('Unpublish', input.articleId, input.userId);

  return { ok: true };
}

export const CLEAR_VIOLATION_REASON_MAX = 1000;

const VIOLATION_METADATA_KEYS = [
  'unpublishedReason',
  'customMessage',
  'unpublishedBy',
  'statusBeforeViolation',
] as const;

/**
 * Hands a violation back to its author to fix, through the author's own edit and publish path, scans
 * included. Never publishes. Unpublished when it had been live; Draft when it was a blocked draft or
 * never went live, since the main app republishes an Unpublished article with the publishedAt it has.
 * Clearing `unpublishedBy` also keeps the queue's Restore from offering to publish it.
 */
export async function clearArticleViolation(input: {
  articleId: number;
  userId: number;
  /** Internal: recorded in the mod activity, never shown to the author. */
  reason: string | null;
}): Promise<ModerateResult> {
  const { articleId: id, userId: moderatorId } = input;
  const reason = input.reason?.trim().slice(0, CLEAR_VIOLATION_REASON_MAX) || null;
  let cleared: { ownerId: number; title: string | null; status: ArticleStatus };
  try {
    cleared = await dbWrite.transaction().execute(async (trx) => {
      const article = await trx
        .selectFrom('Article')
        .select(['status', 'metadata', 'userId', 'title', 'publishedAt'])
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!article) throw new Error(`No article with id ${id}`);
      if (article.status !== ArticleStatus.UnpublishedViolation)
        throw new Error('Article is not unpublished as a violation');

      const before = (article.metadata as ArticleMetadata) ?? {};
      const status =
        before.statusBeforeViolation === ArticleStatus.Draft || !article.publishedAt
          ? ArticleStatus.Draft
          : ArticleStatus.Unpublished;
      const meta = { ...before } as Record<string, unknown>;
      for (const key of VIOLATION_METADATA_KEYS) delete meta[key];

      const result = await trx
        .updateTable('Article')
        .set({
          status,
          metadata: sql`${JSON.stringify(meta)}::jsonb`,
          // The author schedules it again: a lapsed schedule would publish it with no new publish.
          ...(status === ArticleStatus.Draft ? { scheduledAt: null } : {}),
        })
        .where('id', '=', id)
        .where('status', '=', ArticleStatus.UnpublishedViolation)
        .executeTakeFirst();
      if (!result.numUpdatedRows) throw new Error('Article is not unpublished as a violation');

      // In the transaction: the clear does not happen without its record.
      await insertModActivity(
        {
          userId: moderatorId,
          entityType: 'article',
          entityId: id,
          activity: 'clearViolation',
          details: {
            to: status,
            unpublishedReason: before.unpublishedReason ?? null,
            customMessage: before.customMessage ?? null,
            unpublishedBy: before.unpublishedBy ?? null,
            ...(reason ? { reason } : {}),
          },
        },
        trx
      );
      return { ownerId: article.userId, title: article.title, status };
    });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  void notifyViolationCleared(id, cleared);
  return { ok: true };
}

async function notifyViolationCleared(
  id: number,
  { ownerId, title, status }: { ownerId: number; title: string | null; status: ArticleStatus }
): Promise<void> {
  try {
    await getNotifications().createNotification({
      userId: ownerId,
      category: NotificationCategory.System,
      type: 'system-message',
      key: `article-violation-cleared:${id}:${randomUUID()}`,
      details: {
        message: `Your article${
          title ? ` "${title}"` : ''
        } is no longer removed. It is back with you as ${
          status === ArticleStatus.Draft ? 'a draft' : 'unpublished'
        }: edit it and publish it again when it is ready.`,
        url: `/articles/${id}/edit`,
      },
    });
  } catch {
    // The client already logged the failure.
  }
}

async function recordArticleEvent(
  type: 'Delete' | 'Unpublish',
  articleId: number,
  moderatorId: number
): Promise<void> {
  try {
    await getClickhouse().insert({
      table: 'articles',
      values: [{ userId: moderatorId, type, articleId, nsfw: false }],
      format: 'JSONEachRow',
    });
  } catch (err) {
    console.error(`[article-moderation] failed to record ${type.toLowerCase()} event`, err);
  }
}

/**
 * The author's three article counts — every article, the SFW-only one and the public one
 * (`src/server/redis/caches.ts`) — all count Published rows only, so a status change in either
 * direction leaves them wrong for a day (their TTL) unless busted.
 */
const ARTICLE_COUNT_CACHES = ['articleCount', 'articleCount:sfw', 'articleCount:public'] as const;
async function bustArticleCounts(userId: number): Promise<void> {
  for (const name of ARTICLE_COUNT_CACHES)
    await bustCachedObject(`${REDIS_KEYS.CACHES.OVERVIEW_USERS}:${name}`, userId);
}

/**
 * The main app's `unpublishArticleById` as a moderator runs it: always as a violation, with the reason
 * the author's banner is drawn from. Only a Published article — the site refuses anything else, and
 * unpublishing a draft would stamp a violation on something that was never live.
 */
async function unpublishArticle(
  id: number,
  moderatorId: number,
  reason: ArticleUnpublishReason,
  customMessage: string | null
): Promise<void> {
  const userId = await dbWrite.transaction().execute(async (trx): Promise<number> => {
    const article = await trx
      .selectFrom('Article')
      .select(['status', 'publishedAt', 'metadata', 'userId'])
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!article) throw new Error(`No article with id ${id}`);
    if (!article.publishedAt || article.status !== ArticleStatus.Published)
      throw new Error('Article is not published');

    const meta = {
      ...((article.metadata as ArticleMetadata) ?? {}),
      unpublishedReason: reason,
      customMessage,
      unpublishedAt: new Date().toISOString(),
      unpublishedBy: moderatorId,
      // Only a Published article gets here: a restore must publish it again, whatever an earlier
      // block recorded.
      statusBeforeViolation: undefined,
    };
    await trx
      .updateTable('Article')
      .set({
        status: ArticleStatus.UnpublishedViolation,
        metadata: sql`${JSON.stringify(meta)}::jsonb`,
      })
      .where('id', '=', id)
      .execute();
    return article.userId;
  });

  await bustArticleCounts(userId);
}

type RestoredIngestion = 'Scanned' | 'Blocked' | 'Error' | 'Pending';

/**
 * `derived` as the main app's ingestion recompute adjusts it for content urls it holds without an
 * image row: refused counts as blocked, deferred as unscanned, and neither is covered by a
 * moderator's rating.
 */
export function withContentLinkHold(
  derived: RestoredIngestion,
  hold: { deferred: string[]; refused: string[] } | undefined
): RestoredIngestion {
  if (hold?.refused.length) return 'Blocked';
  if (hold?.deferred.length && derived === 'Scanned') return 'Pending';
  return derived;
}

// The main app's share-link lock (`lockAccessTokens` in access-token.service.ts), taken before the
// row lock as it is there, so a link being created waits for this transaction.
const ACCESS_TOKEN_LOCK_CLASS = 0x41544b;

async function restoreArticle(id: number): Promise<void> {
  const userId = await dbWrite.transaction().execute(async (trx): Promise<number> => {
    // A share link made while it was unpublished must not read it again after a later unpublish.
    await sql`SELECT pg_advisory_xact_lock(${ACCESS_TOKEN_LOCK_CLASS}::int, ${id}::int)`.execute(
      trx
    );
    await trx
      .updateTable('AccessToken')
      .set({ revokedAt: new Date() })
      .where('resourceType', '=', 'Article')
      .where('resourceId', '=', id)
      .where('revokedAt', 'is', null)
      .execute();
    const article = await trx
      .selectFrom('Article')
      .select([
        'status',
        'publishedAt',
        'metadata',
        'userId',
        'coverId',
        'bannerId',
        'title',
        'content',
        'ingestion',
        'moderatorNsfwLevel',
      ])
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!article) throw new Error(`No article with id ${id}`);
    if (!UNPUBLISHED.includes(article.status as ArticleStatus))
      throw new Error('Article is not unpublished');
    if (!canRestoreArticle({ ...article, metadata: article.metadata as ArticleMetadata }))
      throw new Error('The author unpublished this article; only they can republish it.');

    const meta = { ...((article.metadata as ArticleMetadata) ?? {}) } as Record<string, unknown>;
    for (const key of VIOLATION_METADATA_KEYS) delete meta[key];
    delete meta.unpublishedAt;
    const status = restoreStatus(article.metadata as ArticleMetadata, article.publishedAt);

    await trx
      .updateTable('Article')
      .set({
        status,
        // Preserve the original publishedAt so a restored article doesn't bump to the top of the feed.
        publishedAt:
          status === ArticleStatus.Published
            ? article.publishedAt ?? new Date()
            : article.publishedAt,
        metadata: sql`${JSON.stringify(meta)}::jsonb`,
        // The author schedules it again: one that lapsed while it was blocked would go live at once.
        ...(status === ArticleStatus.Draft ? { scheduledAt: null } : {}),
      })
      .where('id', '=', id)
      .execute();

    // Re-derive nsfwLevel so a cover raised to X/Blocked while unpublished can't leak into an SFW feed on
    // republish; a moderator override still wins (the COALESCE).
    await sql`
      WITH level AS (
        ${sql.raw(articleImageLevelText())}
        WHERE a.id = ${id}
        GROUP BY a.id
      ),
      moderation_floor AS (
        SELECT a.id, ${sql.raw(articleModerationFloorText('a.id'))} AS "floor"
        FROM "Article" a
        WHERE a.id = ${id}
      )
      UPDATE "Article" a
      SET "nsfwLevel" = COALESCE(
        a."moderatorNsfwLevel",
        GREATEST(a."userNsfwLevel", level."nsfwLevel", mf."floor")
      )
      FROM level JOIN moderation_floor mf ON mf.id = level.id
      WHERE level.id = a.id
        AND COALESCE(
          a."moderatorNsfwLevel",
          GREATEST(a."userNsfwLevel", level."nsfwLevel", mf."floor")
        ) != a."nsfwLevel"
    `.execute(trx);

    // Re-derive ingestion from image scan states + text moderation so a restored article whose cover/content
    // image is Blocked or still unscanned stays hidden instead of silently going live. An image a kept
    // delete hid counts as deleted, as in the main app's recompute.
    const notKeptHidden = sql<boolean>`NOT ${sql.raw(keptHiddenSqlText('i'))}`;
    const conn = await trx
      .selectFrom('ImageConnection as ic')
      .innerJoin('Image as i', 'i.id', 'ic.imageId')
      .select('i.ingestion')
      .where('ic.entityId', '=', id)
      .where('ic.entityType', '=', 'Article')
      .where(notKeptHidden)
      .execute();
    const ownImageIds = [article.coverId, article.bannerId].filter((x): x is number => x != null);
    const own = ownImageIds.length
      ? await trx
          .selectFrom('Image as i')
          .select('i.ingestion')
          .where('i.id', 'in', ownImageIds)
          .where(notKeptHidden)
          .execute()
      : [];
    const states = [...conn.map((c) => c.ingestion), ...own.map((o) => o.ingestion)];
    const total = states.length;
    const terminal = states.filter(
      (s) => s === 'Scanned' || s === 'Blocked' || s === 'Error' || s === 'NotFound'
    ).length;
    const imageBlocked = states.some((s) => s === 'Blocked');
    const imageError = states.some((s) => s === 'Error' || s === 'NotFound');
    const imageDone = total === 0 || terminal === total;

    const textMod = await trx
      .selectFrom('EntityModeration')
      .select(['status', 'blocked'])
      .where('entityType', '=', 'Article')
      .where('entityId', '=', id)
      .executeTakeFirst();
    const hasText =
      (article.title?.trim() ?? '').length > 0 ||
      (article.content ?? '').replace(/<[^>]*>/g, '').trim().length > 0;
    const textBlocked = hasText && textMod?.status === 'Succeeded' && textMod.blocked === true;
    const textError =
      hasText && !!textMod && ['Failed', 'Expired', 'Canceled'].includes(textMod.status);
    const textDone = !hasText || textMod?.status === 'Succeeded';

    // A moderator override must keep the article Scanned even if an image is still non-terminal, else a
    // restored mod-pinned article is wrongly hidden.
    const hasModeratorOverride = article.moderatorNsfwLevel != null;
    const hold = await trx
      .selectFrom('ArticleContentLinkHold')
      .select(['deferred', 'refused'])
      .where('articleId', '=', id)
      .executeTakeFirst();
    const derived: RestoredIngestion = hasModeratorOverride
      ? 'Scanned'
      : imageBlocked || textBlocked
      ? 'Blocked'
      : imageError || textError
      ? 'Error'
      : imageDone && textDone
      ? 'Scanned'
      : 'Pending';
    const next = withContentLinkHold(derived, hold);

    await trx
      .updateTable('Article')
      .set({
        ingestion: sql`${next}::"ArticleIngestionStatus"`,
        ...(next === 'Scanned' && article.ingestion !== 'Scanned'
          ? { contentScannedAt: new Date() }
          : {}),
      })
      .where('id', '=', id)
      .execute();

    return article.userId;
  });

  await bustArticleCounts(userId);
}

/** Deletes the article and queues its orphaned images for deletion. */
async function deleteArticle(id: number, moderatorId: number): Promise<void> {
  // Capture the content image ids before the transaction deletes the connections, or they're lost.
  const contentImageIds = (
    await dbWrite
      .selectFrom('ImageConnection')
      .select('imageId')
      .where('entityId', '=', id)
      .where('entityType', '=', 'Article')
      .execute()
  ).map((c) => c.imageId);

  await dbWrite.transaction().execute(async (trx) => {
    const article = await trx
      .selectFrom('Article')
      .select(['userId', 'coverId', 'bannerId'])
      .where('id', '=', id)
      .executeTakeFirst();
    if (!article) throw new Error(`No article with id ${id}`);

    const candidates = [
      ...new Set(
        [article.coverId, article.bannerId, ...contentImageIds].filter(
          (x): x is number => x != null
        )
      ),
    ].sort((x, y) => x - y);
    // Locked before anything is deleted: two articles deleted together would each still see the
    // other's uncommitted links and both skip a shared image. Images before the article, the order
    // an image delete takes them (its banner foreign key sets the article's column).
    if (candidates.length)
      await trx
        .selectFrom('Image')
        .select('id')
        .where('id', 'in', candidates)
        .orderBy('id')
        .forNoKeyUpdate()
        .execute();

    await trx
      .deleteFrom('File')
      .where('entityId', '=', id)
      .where('entityType', '=', 'Article')
      .execute();
    await trx
      .deleteFrom('ImageConnection')
      .where('entityId', '=', id)
      .where('entityType', '=', 'Article')
      .execute();
    await trx.deleteFrom('Article').where('id', '=', id).execute();

    // A moderator deleting their own article deletes it as its owner.
    await queueImageDeletes(trx, candidates, {
      ownerId: article.userId,
      moderatorDelete: article.userId !== moderatorId,
    });
  });
}
