import { ArticleIngestionStatus, ArticleStatus } from '~/shared/utils/prisma/enums';

/**
 * Published and scanned. `publishedAt` alone outlives a takedown. Not the read check: availability
 * is separate (`canReadArticle`).
 */
export function isArticleLive(article: {
  publishedAt: Date | null;
  status: ArticleStatus;
  ingestion: ArticleIngestionStatus;
}) {
  return (
    article.publishedAt !== null &&
    article.status === ArticleStatus.Published &&
    article.ingestion === ArticleIngestionStatus.Scanned
  );
}
