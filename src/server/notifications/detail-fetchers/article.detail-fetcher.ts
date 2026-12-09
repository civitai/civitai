import type { BareNotification } from '~/server/notifications/base.notifications';
import { createDetailFetcher } from '~/server/notifications/detail-fetchers/base.detail-fetcher';
import {
  articleNotifications,
  NEW_ARTICLE_FROM_FOLLOWING_TYPE,
} from '~/server/notifications/article.notifications';
import { mentionNotifications } from '~/server/notifications/mention.notifications';
import { simpleUserSelect } from '~/server/selectors/user.selector';
import { Flags } from '~/shared/utils/flags';
import { isDefined } from '~/utils/type-guards';

/** Unknown on either side is not visible. */
const isVisibleAtLevel = (nsfwLevel: unknown, browsingLevel: number | undefined) =>
  typeof nsfwLevel === 'number' &&
  typeof browsingLevel === 'number' &&
  Flags.intersects(nsfwLevel, browsingLevel);

/** Removed from `details`, not just the message: the in-app list sends `details` to the client. Rows
 * written before the title left the row still carry it. */
function hideArticle(n: BareNotification) {
  const { articleTitle: _title, ...details } = n.details;
  n.details = { ...details, articleHidden: true };
}

export const articleDetailFetcher = createDetailFetcher({
  types: [
    ...Object.keys(articleNotifications).filter((type) => !type.includes('milestone')),
    ...Object.keys(mentionNotifications),
  ],
  fetcher: async (all, { db, browsingLevel }) => {
    const notifications = all.filter(
      (n) => !(n.type in mentionNotifications) || n.details.mentionedIn === 'article'
    );
    const articleIds = notifications
      .map((n) => n.details.articleId as number | undefined)
      .filter(isDefined);
    if (articleIds.length === 0) return;

    const articles = await db.article.findMany({
      where: { id: { in: articleIds } },
      select: {
        id: true,
        title: true,
        nsfwLevel: true,
        user: { select: simpleUserSelect },
      },
    });

    for (const n of notifications) {
      const article = articles.find((c) => c.id === n.details.articleId);
      if (article) {
        n.details.actor = article.user;
      }
      if (n.type === NEW_ARTICLE_FROM_FOLLOWING_TYPE) {
        const nsfwLevel = article?.nsfwLevel ?? n.details.articleNsfwLevel;
        if (!isVisibleAtLevel(nsfwLevel, browsingLevel)) hideArticle(n);
        else if (article) n.details.articleTitle = article.title;
      }
    }
  },
});
