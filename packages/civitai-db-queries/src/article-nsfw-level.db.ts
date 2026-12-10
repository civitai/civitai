import { keptHiddenSqlText } from './pending-deletes.db';

export type ArticleImageRole = 'cover' | 'banner' | 'body';

/**
 * Whether the "Image" row aliased `alias` counts toward its article's nsfwLevel in `role`. A Blocked
 * cover or banner counts: its level (Blocked) must take the article out of every feed that doesn't
 * show Blocked. A body image counts only once Scanned. An image a kept delete hid never counts.
 */
export function articleImageCountedText(alias: string, role: ArticleImageRole): string {
  const ingestion = role === 'body' ? `= 'Scanned'` : `IN ('Scanned', 'Blocked')`;
  return `(${alias}."ingestion" ${ingestion} AND NOT ${keptHiddenSqlText(alias)})`;
}

const levelText = (counts: (alias: string, role: ArticleImageRole) => string) =>
  `SELECT a.id, GREATEST(
      COALESCE(max(cover."nsfwLevel"), 0),
      COALESCE(max(banner."nsfwLevel"), 0),
      COALESCE(max(content_imgs."nsfwLevel"), 0)
    ) AS "nsfwLevel"
    FROM "Article" a
    LEFT JOIN "Image" cover ON a."coverId" = cover.id AND ${counts('cover', 'cover')}
    LEFT JOIN "Image" banner ON a."bannerId" = banner.id AND ${counts('banner', 'banner')}
    LEFT JOIN "ImageConnection" ic ON ic."entityId" = a.id AND ic."entityType" = 'Article'
    LEFT JOIN "Image" content_imgs
      ON ic."imageId" = content_imgs.id AND ${counts('content_imgs', 'body')}`;

/**
 * `SELECT a.id, <highest counted image level> AS "nsfwLevel" FROM "Article" a ...`, the image part of
 * the level an article is written with. It has no WHERE or GROUP BY: the caller appends
 * `WHERE <a.id filter> GROUP BY a.id`. Image levels are powers of 2, so max() is the highest rating,
 * where bit_or would build a mask that leaks into lower feeds.
 */
export const articleImageLevelText = () => levelText(articleImageCountedText);

/**
 * `articleImageLevelText` as the auto-approve derivation reads it: Scanned images only. Change it
 * only with the auto-approve gate: a moderator resolve snapshots its override basis from this
 * reading and compares against it later.
 */
export const articleScannedImageLevelText = () =>
  levelText((alias) => `${alias}."ingestion" = 'Scanned'`);
