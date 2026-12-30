import { withoutCategoryLock } from '@civitai/shared/article-category';
import { getEdgeUrl } from '~/client-utils/edge-url';
import {
  hasBlockMarker,
  isMinorMatureImage,
  withoutMinorFlag,
} from '~/server/common/image-visibility';
import { articleSemanticEligibleWhere } from '~/server/search-index/articles.search-index';
import {
  articleContentImageSelect,
  articleDetailSelect,
} from '~/server/selectors/article.selector';
import { connectionImageExists, imageSelect } from '~/server/selectors/image.selector';
import { imageForViewer } from '~/shared/utils/image-blocked';
import { readerArticleBody } from '~/server/utils/article-body-media';
import { getArticleImageHolds, getBodyUrlsWithRows } from '~/server/services/article-image-holds';
import { getCategoryTags } from '~/server/services/system-cache';
import { getBaseUrl } from '~/server/utils/url-helpers';
import type { ArticleMetadata } from '~/server/schema/article.schema';
import { articleMetadataForViewer } from '~/server/utils/article-metadata-for-viewer';
import { createWebhookProcessor } from '~/server/webhooks/base.webhooks';
import { servableArticleImage } from '~/shared/utils/article-card-image';

// The article must be one anyone may read. Not its scan state: publishedAt is set once the scan is
// done, and an article left out of its publish window is never sent.
const { ingestion: _ingestion, ...publicArticleWhere } = articleSemanticEligibleWhere;

const baseUrl = getBaseUrl();
export const articleWebhooks = createWebhookProcessor({
  'new-article': {
    displayName: 'New Articles',
    getData: async ({ lastSent, prisma }) => {
      const now = new Date();
      const articles = await prisma.article.findMany({
        where: {
          ...publicArticleWhere,
          publishedAt: {
            gt: lastSent,
            lte: now,
          },
        },
        select: { ...articleDetailSelect, coverImage: { select: { ...imageSelect, minor: true } } },
      });
      if (!articles.length) return [];

      // The cover goes out only as a signed-out viewer would see it.
      const coverIds = articles
        .map((article) => article.coverImage?.id)
        .filter((id): id is number => !!id);
      const bodyImages = await prisma.imageConnection.findMany({
        where: {
          entityType: 'Article',
          entityId: { in: articles.map((article) => article.id) },
          ...connectionImageExists,
        },
        select: {
          entityId: true,
          image: { select: { ...articleContentImageSelect, minor: true } },
        },
      });
      const { withheldByModel: withheld, listedHidden: listed } = await getArticleImageHolds({
        coverIds,
        bodyIds: bodyImages.map((connection) => connection.image.id),
        db: prisma,
      });
      // Each body subtracts its own links, so none are subtracted across articles here.
      const rowUrls = await getBodyUrlsWithRows(
        articles.map((article) => article.content),
        [],
        prisma
      );
      // The body as a signed-out reader is served it.
      const publicBody = (articleId: number, authorId: number, content: string | null) =>
        content &&
        readerArticleBody(
          content,
          bodyImages.filter((c) => c.entityId === articleId).map((c) => c.image),
          listed,
          { rowUrls, ownerId: authorId }
        ).content;
      const publicCover = (image: (typeof articles)[number]['coverImage']) =>
        image &&
        !hasBlockMarker(image) &&
        !withheld.has(image.id) &&
        !listed.has(image.id) &&
        !isMinorMatureImage(image)
          ? servableArticleImage(image)
          : null;

      const articleCategories = await getCategoryTags('article');
      return articles.map(({ cover, coverImage, user, tags: allTags, ...article }) => {
        const shownCover = publicCover(coverImage);
        // `cover` is the same image's key; a legacy article without a cover image keeps it.
        const coverAllowed = !coverImage || !!shownCover;
        const categories: string[] = [];
        const tags: string[] = [];
        for (const { tag } of allTags) {
          if (articleCategories.some((c) => c.id === tag.id)) categories.push(tag.name);
          else tags.push(tag.name);
        }

        return {
          ...article,
          lockedProperties: withoutCategoryLock(article.lockedProperties ?? []),
          metadata: articleMetadataForViewer(article.metadata as ArticleMetadata | null, {
            isOwner: false,
          }),
          content: publicBody(article.id, user.id, article.content),
          coverImage: shownCover && imageForViewer(withoutMinorFlag(shownCover), false),
          type: categories[0] ?? 'article',
          tags,
          cover: coverAllowed && cover ? getEdgeUrl(cover, { width: 450 }) : null,
          creator: {
            username: user.username,
            image: user.image ? getEdgeUrl(user.image, { width: 96 }) : null,
          },
          link: `${baseUrl}/articles/${article.id}`,
        };
      });
    },
  },
});
