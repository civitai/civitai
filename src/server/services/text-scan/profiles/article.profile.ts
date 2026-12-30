import { ARTICLE_CATEGORY_LOCK } from '@civitai/shared/article-category';
import { ARTICLES_SEARCH_INDEX } from '~/server/common/constants';
import { SearchIndexUpdateQueueAction } from '~/server/common/enums';
import { dbWrite } from '~/server/db/client';
import { logToAxiom } from '~/server/logging/client';
import { SearchIndexUpdate } from '~/server/search-index/SearchIndexUpdate';
import { getResourceIdsWithActiveAccessTokens } from '~/server/services/access-token.service';
import { registerTextScanProfile } from '~/server/services/text-scan/profiles';
import {
  isPublicArticle,
  isShareableArticleStatus,
} from '~/server/services/text-scan/public-content';
import {
  articleCategoryTextFields,
  articleTextScanFields,
} from '~/server/services/article-ingestion.helpers';

registerTextScanProfile({
  entityType: 'Article',
  labels: ['nsfw', 'csam'],
  category: {
    tagType: 'article',
    // Raw: no updatedAt bump, and the author's own pick in TagsOnArticle is never touched.
    // One statement, so an answer that lands just after a moderator's override still sees the lock.
    write: async (entityId, tagId) => {
      const changed = await dbWrite.$executeRaw`
        UPDATE "Article" SET "systemCategoryId" = ${tagId}
        WHERE id = ${entityId}
          AND NOT (${ARTICLE_CATEGORY_LOCK} = ANY(COALESCE("lockedProperties", '{}')))
          AND "systemCategoryId" IS DISTINCT FROM ${tagId}::int
      `;
      // The search card shows the category. Logged, not thrown: the category itself is saved.
      if (changed)
        await SearchIndexUpdate.queueUpdate({
          indexName: ARTICLES_SEARCH_INDEX,
          items: [{ id: entityId, action: SearchIndexUpdateQueueAction.Update }],
        }).catch((e) =>
          logToAxiom({
            name: 'text-category',
            type: 'error',
            message: 'search requeue threw',
            entityType: 'Article',
            entityId,
            error: (e as Error).message,
          })
        );
    },
  },
  load: async (ids) => {
    const rows = await dbWrite.article.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        userId: true,
        title: true,
        content: true,
        userNsfwLevel: true,
        status: true,
        scheduledAt: true,
      },
    });
    const shared = await getResourceIdsWithActiveAccessTokens(
      'Article',
      rows.filter((a) => isShareableArticleStatus(a.status)).map((a) => a.id)
    );
    return new Map(
      rows.map((a) => [
        a.id,
        {
          userId: a.userId,
          notPublic: !isPublicArticle(a, shared.has(a.id)),
          declared: { nsfwLevel: a.userNsfwLevel },
          fields: articleTextScanFields(a.title, a.content),
          categoryFields: articleCategoryTextFields(a.title, a.content),
        },
      ])
    );
  },
});
