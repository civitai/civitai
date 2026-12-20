import { NotificationCategory } from '~/server/common/enums';
import { createNotificationProcessor } from '~/server/notifications/base.notifications';
import {
  MINOR_FLAG_KEPT_NOTICE,
  MINOR_FLAG_REMOVED_NOTICE,
  minorReviewAnsweredMessage,
} from '@civitai/shared/minor-review-activity';

export const imageNotifications = createNotificationProcessor({
  // Sent by the moderator app when a minor-queue ruling answers the owner's review request.
  [MINOR_FLAG_KEPT_NOTICE]: {
    displayName: 'Minor flag review: kept',
    category: NotificationCategory.Moderation,
    toggleable: false,
    prepareMessage: ({ details }) => ({
      message: minorReviewAnsweredMessage(true, details.ruledAt),
      url: details.url ?? `/images/${details.imageId}`,
    }),
  },
  [MINOR_FLAG_REMOVED_NOTICE]: {
    displayName: 'Minor flag review: removed',
    category: NotificationCategory.Moderation,
    toggleable: false,
    prepareMessage: ({ details }) => ({
      message: minorReviewAnsweredMessage(false),
      url: details.url ?? `/images/${details.imageId}`,
    }),
  },
  'profile-picture-blocked': {
    displayName: 'Avatar blocked',
    category: NotificationCategory.Moderation,
    prepareMessage: () => ({
      message: 'Your avatar has been blocked.',
      url: '/user/account',
    }),
    prepareQuery: async ({ lastSent }) => `
      WITH data AS (
        SELECT
          i.id "imageId",
          u.id as "userId"
        FROM "Image" i
        JOIN "User" u ON i.id = u."profilePictureId"
        WHERE i."updatedAt" > '${lastSent}' AND i.ingestion = 'Blocked'::"ImageIngestionStatus"
      )
        SELECT
          CONCAT('profile-picture-blocked:',"imageId") "key",
          "userId",
          'profile-picture-blocked' "type",
          '{}'::jsonb "details"
        FROM data
        WHERE NOT EXISTS (SELECT 1 FROM "UserNotificationSettings" uns WHERE uns."userId" = data."userId" AND uns.type = 'profile-picture-blocked')
    `,
  },
});
