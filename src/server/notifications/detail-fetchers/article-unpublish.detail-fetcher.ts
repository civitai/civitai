import { createDetailFetcher } from '~/server/notifications/detail-fetchers/base.detail-fetcher';

/** Rows stored before the sweep kept the note only for 'other' still carry it for every reason. */
export const articleUnpublishDetailFetcher = createDetailFetcher({
  types: ['article-unpublished'],
  fetcher: async (notifications) => {
    for (const n of notifications) {
      if (n.details.reason !== 'other') delete n.details.customMessage;
    }
  },
});
