import type { NextApiRequest, NextApiResponse } from 'next';
import * as z from 'zod';
import { dbRead } from '~/server/db/client';
import { pruneArticleOrphanConnections } from '~/server/services/article.service';
import { WebhookEndpoint } from '~/server/utils/endpoint-helpers';
import { booleanString } from '~/utils/zod-helpers';

/**
 * One-off: prune the article image connections saves left behind while the orphan pass skipped
 * every image with no review state, and recompute each article's rating and ingestion. Without it
 * an image removed from the body still counts toward the article's rating, and a removed blocked
 * image keeps the article Blocked.
 *
 *   GET /api/admin/temp/prune-article-orphan-connections?token=$WEBHOOK_TOKEN   (dry run)
 *   ...&dryRun=false   prunes and recomputes
 *   ...&articleId=<id> one article only
 *
 * Candidates are articles with a connection whose image url is absent from the body text; each is
 * then judged by the save path's own rule (`orphanedArticleImageIds` over the parsed body, cover and
 * banner), so a url spelled differently in the body is kept. Pruned images are not queued for
 * deletion. The dry run reports each article's rating and ingestion before and after. Safe to re-run.
 */
const querySchema = z.object({
  dryRun: booleanString().default(true),
  articleId: z.coerce.number().int().positive().optional(),
});

export default WebhookEndpoint(async (req: NextApiRequest, res: NextApiResponse) => {
  const parsed = querySchema.safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ error: z.prettifyError(parsed.error) });
  const { dryRun, articleId } = parsed.data;

  const candidates = articleId
    ? [{ id: articleId }]
    : await dbRead.$queryRaw<{ id: number }[]>`
        SELECT DISTINCT a.id
        FROM "ImageConnection" c
        JOIN "Article" a ON a.id = c."entityId"
        JOIN "Image" i ON i.id = c."imageId"
        WHERE c."entityType" = 'Article'
          AND position(i.url in coalesce(a.content, '')) = 0
          AND i.id IS DISTINCT FROM a."coverId"
          AND i.id IS DISTINCT FROM a."bannerId"
        ORDER BY a.id
      `;

  const articles = [];
  const errors = [];
  for (const { id } of candidates) {
    try {
      const outcome = await pruneArticleOrphanConnections(id, { dryRun });
      if (outcome?.pruned.length) articles.push({ id, ...outcome });
    } catch (e) {
      errors.push({ id, error: (e as Error).message });
    }
  }

  return res.status(200).json({
    dryRun,
    candidates: candidates.length,
    articlesPruned: articles.length,
    connectionsPruned: articles.reduce((sum, a) => sum + a.pruned.length, 0),
    ratingLowered: articles.filter((a) => a.after.nsfwLevel < a.before.nsfwLevel).length,
    ingestionChanged: articles.filter((a) => a.after.ingestion !== a.before.ingestion).length,
    errors,
    articles,
  });
});
