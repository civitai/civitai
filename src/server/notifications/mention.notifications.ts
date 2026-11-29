import { NotificationCategory } from '~/server/common/enums';
import {
  createNotificationProcessor,
  notBlockedBetween,
} from '~/server/notifications/base.notifications';
import {
  CommentNotificationPriority,
  commentDedupeKeyByShape,
  isModelComment,
  modelPageId,
  notOnHiddenModel,
  notOnHiddenPostText,
  notOnUnpublishedArticle,
  threadTypeLabel,
  threadUrlMap,
  v3AppListingResolved,
  v3EntityJoins,
  v3ThreadDetails,
  withIndefiniteArticle,
} from '~/server/notifications/comment.notifications';
import { poiModelVisibleToColumnSql } from '~/server/utils/poi-model-visibility';

/**
 * How far behind its cursor each mention read looks, as for new articles from followed creators: a
 * row is stamped before it commits and the job takes its cursor before reading the replica, so a row
 * stamped just before a run can first be visible after it. Re-reading tells nobody twice:
 * UserNotification is unique per (notification, user).
 */
const MENTION_LOOKBACK = '5 minutes';
const since = (lastSent: string) => `'${lastSent}'::timestamp - interval '${MENTION_LOOKBACK}'`;

// Edits re-emit the comment's key, relying on UserNotification's unique (notificationId, userId) to
// skip people already told. Those rows are cleaned up, so don't widen the window to old comments.
// An author can still edit a comment moderation removed, hence the visibility filters.
export const liveCommentCreatedOrEditedSince = (lastSent: string) =>
  `c."createdAt" > '${lastSent}'::timestamp - interval '1 day'
          AND (c."createdAt" > ${since(lastSent)} OR c."updatedAt" > ${since(lastSent)})
          AND c."tosViolation" = false
          AND c.hidden IS NOT TRUE`;

export const modelDescriptionPublishedOrEditedSince = (lastSent: string) =>
  `(m."publishedAt" > ${since(lastSent)} OR m."updatedAt" > ${since(lastSent)})`;

/**
 * The people a document names who may be told, each once: the first `cap` in document order.
 * Recipient filters run before the cap, so names that can't be told don't use it up.
 */
const mentionRecipients = ({
  text,
  authorId,
  nsfwLevel,
  cap,
  andWhere = '',
}: {
  text: string;
  authorId: string;
  nsfwLevel: string;
  cap: number;
  andWhere?: string;
}) => `
          SELECT x.id "ownerId"
          FROM (
            SELECT CAST(r.m[1] AS INT) id, MIN(r.ord) first_at
            FROM regexp_matches(${text}, '"mention:(\\d+)"', 'g') WITH ORDINALITY r(m, ord)
            GROUP BY 1
          ) x
          JOIN "User" ru ON ru.id = x.id
          WHERE x.id <> ${authorId}
            AND ru."bannedAt" IS NULL
            AND ru."deletedAt" IS NULL
            AND (${nsfwLevel} & ru."browsingLevel") <> 0
            AND NOT EXISTS (SELECT 1 FROM "UserNotificationSettings" WHERE "userId" = ru.id AND type = 'new-mention')
            AND ${notBlockedBetween('ru.id', authorId)}${andWhere}
          ORDER BY x.first_at
          LIMIT ${cap}`;

export const ARTICLE_MENTION_CAP = 10;
export const ARTICLE_MENTION_EDIT_WINDOW = '30 days';
// GREATEST skips NULLs, so a never-scanned article still counts its publish and edit times.
const ARTICLE_TOUCHED_AT = `GREATEST(a."publishedAt", a."updatedAt", a."contentScannedAt")`;

/**
 * People named in a live article, each once: the first `ARTICLE_MENTION_CAP` who would be notified,
 * in document order (`mentionRecipients`). The cap is per run, not per article lifetime: nothing
 * outside the notification rows records who was told.
 *
 * Re-read when the article goes live or is edited since the last run. Like comment edits, it
 * re-emits the article's key and relies on UserNotification's unique (notificationId, userId) to
 * skip people already told. Those rows are deleted by the admin cleanup with a caller-chosen cutoff,
 * so the window after publish only holds while that cutoff is older than the window.
 * `contentScannedAt` is a trigger too: the scan that clears an edit marks the article Scanned with
 * raw SQL that leaves `updatedAt` alone, and until then `ingestion` keeps it from notifying.
 *
 * Unlisted and Private articles are skipped: the notification would hand out a link the author kept
 * off the feed. The ingestion and browsingLevel gates match the article feed's.
 */
export const articleMentionsSql = (lastSent: string) => `
        SELECT
          am."ownerId",
          a."userId" "actorId",
          JSONB_BUILD_OBJECT(
            'mentionedIn', 'article',
            'articleId', a.id,
            'articleTitle', a.title,
            'username', u.username
          ) "details"
        FROM "Article" a
        JOIN "User" u ON u.id = a."userId"
        CROSS JOIN LATERAL (${mentionRecipients({
          text: 'a.content',
          authorId: 'a."userId"',
          nsfwLevel: 'a."nsfwLevel"',
          cap: ARTICLE_MENTION_CAP,
        })}
        ) am
        -- Matches "Article_mention_scan_idx" exactly (expression and partial predicate), or this is
        -- a seq scan of every article each run.
        WHERE ${ARTICLE_TOUCHED_AT} > ${since(lastSent)}
          AND a.status = 'Published'
          AND a.ingestion = 'Scanned'
          AND a."publishedAt" > now() - interval '${ARTICLE_MENTION_EDIT_WINDOW}'
          AND a."publishedAt" <= now()
          AND NOT a."tosViolation"
          AND NOT a.unlisted
          AND a.availability <> 'Private'
          AND a.content LIKE '%"mention:%'
          AND u."bannedAt" IS NULL
          AND NOT u.muted`;

const POST_VERDICT_SETTLE = '1 minute';

/**
 * The post's title and description have a text-scan verdict and no csam hold is open on them, as
 * the article reader waits for `ingestion = 'Scanned'`. An edit marks the verdict Pending again, and
 * the verdict callback stamps `updatedAt` (`stampPostTextVerdict`), which re-reads the post.
 *
 * The callback records the verdict before it writes any csam hold, so a verdict counts only once it
 * has settled. The run that skips a post for that reason is less than the lookback after the stamp,
 * so a later run still re-reads it.
 */
const postTextScannedAndNotHeld = (p: string) => `EXISTS (
            SELECT 1 FROM "EntityModeration" pem
            WHERE pem."entityType" = 'Post' AND pem."entityId" = ${p}.id AND pem.status = 'Succeeded'
              AND pem."updatedAt" <= now() - interval '${POST_VERDICT_SETTLE}'
          )
          AND NOT EXISTS (
            SELECT 1 FROM "TextScanHold" pth
            WHERE pth."entityType" = 'Post' AND pth."entityId" = ${p}.id AND pth.label = 'csam'
              AND pth.status IN ('Pending', 'Confirmed')
          )`;

export const POST_MENTION_CAP = 10;
export const POST_MENTION_EDIT_WINDOW = '30 days';
const POST_TOUCHED_AT = `GREATEST(p."publishedAt", p."updatedAt")`;

/**
 * People named in a live post's description, as `articleMentionsSql` does for articles: each once,
 * the first `POST_MENTION_CAP` who would be notified, in document order, re-read on publish or edit.
 *
 * Re-read when `publishedAt` or `updatedAt` moves: an edit or a republish stamps `updatedAt`, and so
 * do the post's text-scan verdict and its first rating (`updatePostNsfwLevels`), the two things a
 * new post waits on. The notification key keeps a re-read from telling anyone twice.
 *
 * A post on a `poi` model is visible only to the model's owner and moderators. Moderator status is
 * not looked up here, so only the owner is told.
 */
export const postMentionsSql = (lastSent: string) => `
        SELECT
          pm."ownerId",
          p."userId" "actorId",
          JSONB_BUILD_OBJECT(
            'mentionedIn', 'post',
            'postId', p.id,
            'postTitle', p.title,
            'username', u.username
          ) "details"
        FROM "Post" p
        JOIN "User" u ON u.id = p."userId"
        CROSS JOIN LATERAL (${mentionRecipients({
          text: 'p.detail',
          authorId: 'p."userId"',
          nsfwLevel: 'p."nsfwLevel"',
          cap: POST_MENTION_CAP,
          andWhere: `
            AND NOT EXISTS (
              SELECT 1 FROM "ModelVersion" pmv
              JOIN "Model" pmm ON pmm.id = pmv."modelId"
              WHERE pmv.id = p."modelVersionId" AND NOT ${poiModelVisibleToColumnSql(
                'pmm',
                'ru.id'
              )}
            )`,
        })}
        ) pm
        -- Matches "Post_mention_scan_idx" exactly (expression and partial predicate), or this is a
        -- seq scan of every post each run.
        WHERE ${POST_TOUCHED_AT} > ${since(lastSent)}
          AND p."publishedAt" IS NOT NULL
          AND p.detail LIKE '%"mention:%'
          AND p."publishedAt" <= now()
          AND p."publishedAt" > now() - interval '${POST_MENTION_EDIT_WINDOW}'
          AND p."nsfwLevel" <> 0
          AND NOT p."tosViolation"
          AND NOT p.unlisted
          AND p.availability <> 'Private'
          AND ${postTextScannedAndNotHeld('p')}
          AND u."bannedAt" IS NULL
          AND NOT u.muted`;

// Moveable (possibly)

export const mentionNotifications = createNotificationProcessor({
  'new-mention': {
    defaultPush: true,
    displayName: 'New @mentions',
    category: NotificationCategory.Comment,
    priority: CommentNotificationPriority.Mention,
    prepareMessage: ({ details }) => {
      const isThreadAddressed =
        details.mentionedIn === 'comment' && details.threadType !== undefined;
      if (isThreadAddressed) {
        const url = threadUrlMap(details);
        // The shared `threadTypeLabel` names the ENTITY; `'comment thread'` is this sentence's
        // own shaping of the unaddressable fallback ("…on a comment thread" reads, "…on a
        // comment" does not) and stays local — folding it into the shared map would give the
        // reply consumers "a comment thread comment you made".
        //
        // The article comes from `withIndefiniteArticle`, which is handed the noun and nothing
        // else, so it cannot disagree with the word printed beside it. See its docstring.
        const noun =
          details.threadType === 'comment' ? 'comment thread' : threadTypeLabel(details.threadType);
        return {
          message: `${details.username} mentioned you in a comment on ${withIndefiniteArticle(
            noun
          )}`,
          url,
        };
      } else if (details.mentionedIn === 'comment') {
        if (details.parentType === 'review') return;

        return {
          message: `${details.username} mentioned you in a ${details.parentType} on ${details.modelName}`,
          url: `/models/${details.modelId}?dialog=${details.parentType}Thread&${details.parentType}Id=${details.parentId}&highlight=${details.commentId}`,
        };
      } else if (details.mentionedIn === 'article') {
        return {
          message: `${details.username} mentioned you in the article "${details.articleTitle}"`,
          url: `/articles/${details.articleId}`,
        };
      } else if (details.mentionedIn === 'post') {
        return {
          message: details.postTitle
            ? `${details.username} mentioned you in the post "${details.postTitle}"`
            : `${details.username} mentioned you in a post`,
          url: `/posts/${details.postId}`,
        };
      }
      return {
        message: `${details.username} mentioned you in the description of ${details.modelName}`,
        url: `/models/${details.modelId}`,
      };
    },
    prepareQuery: ({ lastSent }) => `
      WITH new_mentions AS (
        SELECT DISTINCT
          CAST(unnest(regexp_matches(c.content, '"mention:(\\d+)"', 'g')) as INT) "ownerId",
          -- The recipient is produced by unnest() in this select list, so it can't be referenced
          -- from these WHERE clauses. The author is carried out instead, and the block filter runs
          -- once on the outer query where both sides are finally in scope.
          c."userId" "actorId",
          CASE WHEN ${isModelComment('c')} THEN JSONB_BUILD_OBJECT(
            'version', 4,
            'mentionedIn', 'comment',
            'modelId', c."entityId",
            'commentId', ${modelPageId('c')},
            'parentId', ${modelPageId('p')},
            'parentType', CASE WHEN c."parentId" IS NOT NULL THEN 'comment' ELSE 'review' END,
            'modelName', m.name,
            'username', u.username
          ) ELSE ${v3ThreadDetails(`'mentionedIn', 'comment',`)} END "details"
        FROM "CommentV3" c
        JOIN "User" u ON c."userId" = u.id
        LEFT JOIN "CommentV3" p ON p.id = c."parentId"
        LEFT JOIN "Model" m ON ${isModelComment('c')} AND m.id = c."entityId"
        ${v3EntityJoins('c')}
        WHERE ${liveCommentCreatedOrEditedSince(lastSent)}
          AND c."deletedAt" IS NULL
          AND c."entityType"::text <> 'featurePage'
          AND c.content LIKE '%"mention:%'
          AND (NOT ${isModelComment('c')} OR m."userId" > 0)
          -- Same slug-resolution guard the reply processors carry: those threads are addressed by
          -- SLUG, the join above supplies it, and only a row the join failed on is dropped.
          AND ${v3AppListingResolved('c')}
          AND ${notOnUnpublishedArticle('c')}
          AND ${notOnHiddenModel('c')}
          AND ${notOnHiddenPostText('c')}

        UNION

        SELECT DISTINCT
          CAST(unnest(regexp_matches(m.description, '"mention:(\\d+)"', 'g')) as INT) "ownerId",
          m."userId" "actorId",
          JSONB_BUILD_OBJECT(
            'mentionedIn', 'model',
            'modelId', m.id,
            'modelName', m.name,
            'username', u.username
          ) "details"
        FROM "Model" m
        JOIN "User" u ON m."userId" = u.id
        WHERE m."userId" > 0
          AND ${modelDescriptionPublishedOrEditedSince(lastSent)}
          AND m.description LIKE '%"mention:%'
          AND m.status = 'Published'

        UNION
${articleMentionsSql(lastSent)}

        UNION
${postMentionsSql(lastSent)}
      )
      SELECT
        concat('new-mention:user:', case when details->>'mentionedIn' = 'model' then 'model:' when details->>'mentionedIn' = 'article' then 'article:' when details->>'mentionedIn' = 'post' then 'post:' when details->>'threadType' is not null then 'v2:' else 'v1:' end, coalesce(details->>'commentId', details->>'modelId', details->>'articleId', details->>'postId')) "key",
        -- Claiming the dedupe key SUPPRESSES every other notification for this comment, so only claim it
        -- when this mention is a worthy replacement — i.e. prepareMessage above yields a message AND a
        -- working URL. Three ways it doesn't:
        --   * mentionedIn = 'model' — a model DESCRIPTION mention, no comment behind it at all
        --   * threadType 'comment' — the fallback for an entity threadUrlMap can't address, which
        --     renders a dead link
        --   * model parentType 'review' — prepareMessage bails and returns undefined, so the row
        --     renders as NOTHING. Left unguarded this silently swallows the new-comment the user
        --     should have got.
        -- Anything excluded here still delivers as its own (lower-priority) notification, unchanged.
        case
          when details->>'mentionedIn' <> 'comment' then null
          when details->>'threadType' is not null then
            case when details->>'threadType' <> 'comment' then ${commentDedupeKeyByShape} end
          when details->>'parentType' = 'comment' then ${commentDedupeKeyByShape}
        end "dedupeKey",
        "ownerId"    "userId",
        'new-mention' "type",
        details
      FROM new_mentions r
      WHERE
        NOT EXISTS (SELECT 1 FROM "UserNotificationSettings" WHERE "userId" = "ownerId" AND type = 'new-mention')
        AND ${notBlockedBetween('r."ownerId"', 'r."actorId"')}
    `,
  },
});
