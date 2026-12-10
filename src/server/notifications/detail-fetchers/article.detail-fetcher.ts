import type { BareNotification } from '~/server/notifications/base.notifications';
import { createDetailFetcher } from '~/server/notifications/detail-fetchers/base.detail-fetcher';
import {
  articleNotifications,
  isArticleVisibleAtLevel,
  NEW_ARTICLE_FROM_FOLLOWING_TYPE,
} from '~/server/notifications/article.notifications';
import { mentionNotifications } from '~/server/notifications/mention.notifications';
import { simpleUserSelect } from '~/server/selectors/user.selector';
import { isDefined } from '~/utils/type-guards';

/** The client receives `details`; rows written before the title left the row still carry it. */
function dropTitle(n: BareNotification) {
  const { articleTitle: _title, ...details } = n.details;
  n.details = details;
}

/** The article feed's gates, as the notification query applies them at send time. */
const isListed = (article: {
  status: string;
  ingestion: string;
  tosViolation: boolean;
  unlisted: boolean;
  availability: string;
}) =>
  article.status === 'Published' &&
  article.ingestion === 'Scanned' &&
  !article.tosViolation &&
  !article.unlisted &&
  article.availability !== 'Private';

export const articleDetailFetcher = createDetailFetcher({
  types: [
    ...Object.keys(articleNotifications).filter((type) => !type.includes('milestone')),
    ...Object.keys(mentionNotifications),
  ],
  fetcher: async (all, { db, browsingLevel, offSite, domainCap }) => {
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
        status: true,
        ingestion: true,
        tosViolation: true,
        unlisted: true,
        availability: true,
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
        dropTitle(n);
        // In the app the list decides from the viewer's current level (`withArticleVisibility`),
        // within what the domain may be sent. Only an explicit `null` cap lifts the check.
        const level = offSite ? browsingLevel : domainCap;
        if (!offSite) n.details.articleNsfwLevel = nsfwLevel;
        if (level !== null && !isArticleVisibleAtLevel(nsfwLevel, level)) {
          n.details.articleHidden = true;
        } else if (article && isListed(article)) n.details.articleTitle = article.title;
      }
    }
  },
});
