import { NotificationCategory } from '~/server/common/enums';
import {
  articleUnpublishReasons,
  getArticleUnpublishReason,
} from '~/server/common/moderation-helpers';
import { createNotificationProcessor } from '~/server/notifications/base.notifications';

// Only a reason a moderator picks sends a notification; anything else sends and stores nothing.
// The keys are this module's own constants, so quoting them inline is safe.
const PICKABLE_REASONS_SQL = Object.keys(articleUnpublishReasons)
  .map((key) => `'${key}'`)
  .join(', ');

export const articleUnpublishNotifications = createNotificationProcessor({
  'article-unpublished': {
    displayName: 'Article unpublished',
    category: NotificationCategory.System,
    toggleable: false,
    prepareMessage: ({ details }) => {
      if (!details) return undefined;

      const reasonCopy =
        details.reason !== 'other'
          ? getArticleUnpublishReason(details.reason)?.notificationMessage
          : details.customMessage;

      return {
        message: reasonCopy
          ? `Your article "${details.articleTitle}" has been unpublished: ${reasonCopy}`
          : `Your article "${details.articleTitle}" has been unpublished.`,
        url: `/articles/${details.articleId}`,
      };
    },
    prepareQuery: ({ lastSent }) => `
      WITH unpublished AS (
        SELECT DISTINCT
          a."userId",
          jsonb_build_object(
            'articleId', a.id,
            'articleTitle', a.title,
            'reason', a.metadata->>'unpublishedReason',
            'customMessage', CASE
              WHEN a.metadata->>'unpublishedReason' = 'other' THEN a.metadata->>'customMessage'
            END
          ) "details"
        FROM "Article" a
        WHERE a.metadata->>'unpublishedReason' IN (${PICKABLE_REASONS_SQL})
          AND (a.metadata->>'unpublishedAt')::timestamp > '${lastSent}'
      )
      SELECT
        concat('article-unpublished:', details->>'articleId', ':', '${lastSent}') "key",
        "userId",
        'article-unpublished' "type",
        details
      FROM unpublished;
    `,
  },
});
