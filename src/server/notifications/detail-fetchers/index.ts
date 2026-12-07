import { dbRead } from '~/server/db/client';
import type { BareNotification } from '~/server/notifications/base.notifications';
import type { DetailFetcherContext } from '~/server/notifications/detail-fetchers/base.detail-fetcher';
import { appReviewDetailFetcher } from '~/server/notifications/detail-fetchers/app-review.detail-fetcher';
import { appReviewReplyDetailFetcher } from '~/server/notifications/detail-fetchers/app-review-reply.detail-fetcher';
import { articleDetailFetcher } from '~/server/notifications/detail-fetchers/article.detail-fetcher';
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
  buzzDetailFetcher,
  followDetailFetcher,
  reviewDetailFetcher,
  placementDetailFetcher,
  modelFaceDetailFetcher,
  appReviewDetailFetcher,
  appReviewReplyDetailFetcher,
];

/** Email and push: read off-site, where a host with no known site gets .com's answer. */
export const OFF_SITE_READER = { site: 'com', showSfwFace: true } as const;

/**
 * The face is the reader's: from their host and browsing level in the app; email and push have no
 * site and are shown off-site, so they get `OFF_SITE_READER`.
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
