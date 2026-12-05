/**
 * Which images belong to the moderation review vector set, and in which lane. One SQL rule, used by
 * the event handler, the drain, the sweep and the proof.
 *
 * `rulingSql` and `notOwnerWrittenSql` are copies of packages/civitai-shared/src/minor-review-activity.ts:
 * this app depends on no workspace package (see its MIGRATION.md).
 * src/server/services/__tests__/review-vector-predicate-parity.test.ts pins them to the originals.
 */
import { csamFlaggedImageSql } from '../image-flags';

/** Days a row is kept, and how far back the sweep looks for rulings. */
export const RETENTION_DAYS = 90;

/** The newest ruling an image in the set carries. */
const SET_RULING = 'minor:true';

function alias(name: string): string {
  if (!/^[a-z_][a-z0-9_]*$/i.test(name)) throw new Error(`Bad table alias: ${name}`);
  return name;
}

/** SQL: the ModActivity row aliased `alias` was not written by an image's owner. */
export const notOwnerWrittenSql = (alias: string) =>
  `${alias}.details->>'by' IS DISTINCT FROM 'owner'`;

const releasedSql = (alias: string) => `(
  ${alias}.activity = 'clearMinor'
  OR (${alias}.activity = 'minor:false' AND ${notOwnerWrittenSql(alias)})
)`;

/** SQL: the ModActivity row aliased `alias` is a moderator's ruling on the image's flag. */
export const rulingSql = (alias: string) => `(
  ${releasedSql(alias)}
  OR ${alias}.activity = 'minorQueueAccept'
  OR (${alias}.activity = 'minor:true' AND ${notOwnerWrittenSql(alias)})
  OR (${alias}.activity = 'review' AND ${alias}.details->>'queue' = 'minor')
)`;

/** SQL: the newest moderator ruling on the image aliased `image`, its activity and time. */
function latestRulingSql(image: string, column: 'activity' | '"createdAt"') {
  return `(SELECT ma.${column} FROM "ModActivity" ma
    WHERE ma."entityType" = 'image' AND ma."entityId" = ${image}.id AND ${rulingSql('ma')}
    ORDER BY ma."createdAt" DESC, ma.id DESC LIMIT 1)`;
}

/** SQL: the owner of the image aliased `image` has an account that is not deleted. */
export function ownerActiveSql(image: string): string {
  const i = alias(image);
  return `EXISTS (SELECT 1 FROM "User" u WHERE u.id = ${i}."userId" AND u."deletedAt" IS NULL)`;
}

/** SQL, never NULL: the image aliased `image` is in the set. */
export function inSetSql(image: string): string {
  const i = alias(image);
  return `COALESCE((${i}.minor = true
    AND (${i}."needsReview" IS NULL OR ${i}."needsReview" = 'csam')
    AND NOT EXISTS (SELECT 1 FROM "Appeal" ap
      WHERE ap."entityType" = 'Image' AND ap."entityId" = ${i}.id AND ap.status = 'Pending')
    AND ${ownerActiveSql(i)}
    AND ${latestRulingSql(i, 'activity')} = '${SET_RULING}'), false)`;
}

/** SQL, never NULL: the newest ruling on the image aliased `image` is inside the retention window. */
export function rulingRecentSql(image: string): string {
  const i = alias(image);
  return `COALESCE(${latestRulingSql(
    i,
    '"createdAt"'
  )} > now() - interval '${RETENTION_DAYS} days', false)`;
}

/** SQL, never NULL: the image aliased `image` goes in the blocked lane, which is never embedded. */
export function blockedLaneSql(image: string): string {
  const i = alias(image);
  return `COALESCE((${csamFlaggedImageSql(i)} OR ${i}.ingestion::text = 'Blocked'
    OR ${i}."needsReview" IS NOT DISTINCT FROM 'csam'), true)`;
}

/** SQL: image ids with a moderator's set ruling written inside the retention window. */
export const recentSetRulingIdsSql = `SELECT DISTINCT ma."entityId" AS id FROM "ModActivity" ma
  WHERE ma."createdAt" > now() - interval '${RETENTION_DAYS} days'
    AND ma."entityType" = 'image' AND ma."entityId" IS NOT NULL
    AND ma.activity = '${SET_RULING}' AND ${notOwnerWrittenSql('ma')}`;
