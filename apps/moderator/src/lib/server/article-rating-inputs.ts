import type { Kysely, Transaction } from 'kysely';
import { sql } from '@civitai/db/kysely';
import type { DB } from '@civitai/db-schema/kysely';
import {
  articleImageCountedText,
  type ArticleImageRole,
} from '@civitai/db-queries/article-nsfw-level';
import { articleModerationFloorText, scanFloorText } from '@civitai/shared/rated-entity-sql';

export type { ArticleImageRole };

export type ArticleRatingInputImage = {
  id: number;
  role: ArticleImageRole;
  nsfwLevel: number;
  url: string;
  type: string;
  /** Per `minorFlaggedSqlText`. */
  minor: boolean;
  /** Withheld from moderators without the CSAM grant; never shown on this card, for anyone. */
  withheld?: true;
};

/**
 * What sets an article's derived rating, as `updateArticleNsfwLevels` (main app,
 * nsfwLevels.service.ts) computes it: the highest of the author's level, the counted cover, banner and
 * body images, and the moderation floor. `setters` are the counted images at that level.
 */
export type ArticleRatingInputs = {
  articleId: number;
  derivedLevel: number;
  authorLevel: number;
  moderatorLevel: number | null;
  /** The moderation floor, and the part of it a text-scan verdict sets; the rest is an XGuard flag or
   *  an actioned NSFW report, both R. */
  floor: number;
  textScanFloor: number;
  setters: ArticleRatingInputImage[];
  setterTotal: number;
  /** Counted images below the derived level. */
  belowCount: number;
  /** Images that count in no role yet: unscanned, failed, hidden by a kept delete, or a Blocked body image. */
  uncountedCount: number;
};

/** Flagged minor or in the minor queue: any moderator may see it, and sending it is logged. */
export const minorFlaggedSqlText = (alias: string) =>
  `(COALESCE(${alias}.minor, false) OR COALESCE(${alias}."needsReview" = 'minor', false))`;

/** The most setter images one article sends; `setterTotal` carries the rest as a count. */
const SETTER_CAP = 24;

/** The same images `updateArticleNsfwLevels` reads, each with whether it counts toward the level. */
const articleImagesSql = (articleIds: number[]) => sql<{
  articleId: number;
  id: number;
  role: ArticleImageRole;
  nsfwLevel: number;
  url: string;
  type: string;
  minor: boolean;
  counted: boolean;
}>`
  SELECT x."articleId", i.id, x.role, i."nsfwLevel", i.url, i.type::text AS type,
    ${sql.raw(minorFlaggedSqlText('i'))} AS minor,
    (CASE WHEN x.role = 'body' THEN ${sql.raw(articleImageCountedText('i', 'body'))}
      ELSE ${sql.raw(articleImageCountedText('i', 'cover'))} END) AS counted
  FROM (
    SELECT a.id AS "articleId", a."coverId" AS "imageId", 'cover' AS role FROM "Article" a
      WHERE a.id IN (${sql.join(articleIds)}) AND a."coverId" IS NOT NULL
    UNION ALL
    SELECT a.id, a."bannerId", 'banner' FROM "Article" a
      WHERE a.id IN (${sql.join(articleIds)}) AND a."bannerId" IS NOT NULL
    UNION ALL
    SELECT ic."entityId", ic."imageId", 'body' FROM "ImageConnection" ic
      WHERE ic."entityType" = 'Article' AND ic."entityId" IN (${sql.join(articleIds)})
  ) x
  JOIN "Image" i ON i.id = x."imageId"`;

const ROLE_ORDER: Record<ArticleImageRole, number> = { body: 0, cover: 1, banner: 2 };

export async function getArticleRatingInputs(
  db: Kysely<DB> | Transaction<DB>,
  articleIds: number[]
): Promise<Map<number, ArticleRatingInputs>> {
  const out = new Map<number, ArticleRatingInputs>();
  if (!articleIds.length) return out;
  const [articles, images] = await Promise.all([
    sql<{
      id: number;
      userNsfwLevel: number;
      moderatorNsfwLevel: number | null;
      floor: number;
      textScanFloor: number;
    }>`
      SELECT a.id, a."userNsfwLevel", a."moderatorNsfwLevel",
        ${sql.raw(articleModerationFloorText('a.id'))} AS "floor",
        ${sql.raw(scanFloorText('Article', 'a.id'))} AS "textScanFloor"
      FROM "Article" a
      WHERE a.id IN (${sql.join(articleIds)})`.execute(db),
    articleImagesSql(articleIds).execute(db),
  ]);

  for (const a of articles.rows) {
    const own = images.rows.filter((i) => i.articleId === a.id);
    const counted = own.filter((i) => i.counted);
    const countedIds = new Set(counted.map((i) => i.id));
    const imageLevel = Math.max(0, ...counted.map((i) => i.nsfwLevel));
    const derivedLevel = Math.max(a.userNsfwLevel, imageLevel, a.floor);
    // An image that is both cover and body is listed once, under its first role.
    const seen = new Set<number>();
    const setters = counted
      .filter((i) => derivedLevel > 0 && i.nsfwLevel === derivedLevel)
      .sort((x, y) => ROLE_ORDER[x.role] - ROLE_ORDER[y.role] || x.id - y.id)
      .filter((i) => !seen.has(i.id) && !!seen.add(i.id))
      .map(({ id, role, nsfwLevel, url, type, minor }) => ({
        id,
        role,
        nsfwLevel,
        url,
        type,
        minor,
      }));
    out.set(a.id, {
      articleId: a.id,
      derivedLevel,
      authorLevel: a.userNsfwLevel,
      moderatorLevel: a.moderatorNsfwLevel,
      floor: a.floor,
      textScanFloor: a.textScanFloor,
      setters: setters.slice(0, SETTER_CAP),
      setterTotal: setters.length,
      belowCount: new Set(counted.filter((i) => i.nsfwLevel < derivedLevel).map((i) => i.id)).size,
      uncountedCount: new Set(own.filter((i) => !countedIds.has(i.id)).map((i) => i.id)).size,
    });
  }
  return out;
}

/** Whether `imageId` is a counted image of `articleId` (cover, banner or body), the images a re-rate
 *  from its dispute card may touch. */
export async function isCountedArticleImage(
  db: Kysely<DB> | Transaction<DB>,
  articleId: number,
  imageId: number
): Promise<boolean> {
  const { rows } = await sql<{ counted: boolean }>`
    SELECT s.counted FROM (${articleImagesSql([articleId])}) s WHERE s.id = ${imageId}`.execute(db);
  return rows.some((r) => r.counted);
}
