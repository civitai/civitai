import { dbRead } from '~/server/db/client';
import { getServerBrowsingLevel } from '~/server/utils/browsing-level';
import type { BareNotification } from '~/server/notifications/base.notifications';
import type { DetailFetcherContext } from '~/server/notifications/detail-fetchers/base.detail-fetcher';
import { appReviewDetailFetcher } from '~/server/notifications/detail-fetchers/app-review.detail-fetcher';
import { appReviewReplyDetailFetcher } from '~/server/notifications/detail-fetchers/app-review-reply.detail-fetcher';
import { articleDetailFetcher } from '~/server/notifications/detail-fetchers/article.detail-fetcher';
import { articleUnpublishDetailFetcher } from '~/server/notifications/detail-fetchers/article-unpublish.detail-fetcher';
import { buzzDetailFetcher } from '~/server/notifications/detail-fetchers/buzz.detail-fetcher';
import { commentDetailFetcher } from '~/server/notifications/detail-fetchers/comment.detail-fetcher';
import { followDetailFetcher } from '~/server/notifications/detail-fetchers/follow.detail-fetcher';
import { modelDetailFetcher } from '~/server/notifications/detail-fetchers/model.detail-fetcher';
import { modelFaceDetailFetcher } from '~/server/notifications/detail-fetchers/model-face.detail-fetcher';
import { placementDetailFetcher } from '~/server/notifications/detail-fetchers/placement.detail-fetcher';
import { reviewDetailFetcher } from '~/server/notifications/detail-fetchers/review.detail-fetcher';

const detailFetchers = [
  commentDetailFetcher,
  modelDetailFetcher,
  articleDetailFetcher,
  articleUnpublishDetailFetcher,
  buzzDetailFetcher,
  followDetailFetcher,
  reviewDetailFetcher,
  placementDetailFetcher,
  modelFaceDetailFetcher,
  appReviewDetailFetcher,
  appReviewReplyDetailFetcher,
];

export type OffSiteRecipient = {
  browsingLevel?: number | null;
  showNsfw?: boolean | null;
  isModerator?: boolean | null;
};

/**
 * Email, push and digest: read off-site, where a host with no known site gets .com's answer, at the
 * level the recipient's saved settings give where mature content is allowed. No saved level is 0.
 */
export const offSiteReader = (recipient: OffSiteRecipient | null | undefined) =>
  ({
    site: 'com',
    showSfwFace: true,
    offSite: true,
    browsingLevel: recipient?.browsingLevel
      ? getServerBrowsingLevel({ canViewNsfw: true, user: recipient })
      : 0,
  } as const);

/**
 * What is shown is the reader's: from their host and browsing level in the app; email, push and
 * digest have no site and are shown off-site, so they get `offSiteReader`.
 */
export async function populateNotificationDetails(
  notifications: BareNotification[],
  reader: Omit<DetailFetcherContext, 'db'>
) {
  for (const { types, fetcher } of detailFetchers) {
    const targetNotifications = notifications.filter((n) => types.includes(n.type));
    await fetcher(targetNotifications, { db: dbRead, ...reader });
  }
}
