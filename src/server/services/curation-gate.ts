import { Prisma } from '@prisma/client';
import { childBrowsingTagIds } from '@civitai/shared';
import { dbRead } from '~/server/db/client';

/**
 * The ids among `imageIds` the selector may pick. Reads "KnightsImageGate" rather than restating
 * it: `skillCheckLasting` is servable plus every lasting skill-check exclusion, and
 * `modReviewContent` the moderator-review content rule. No gate row means not kept. Images with
 * an enabled child-browsing tag or a private excluded tag are not kept either.
 */
export function buildGateKeptSql(imageIds: number[], excludedTagIds: number[]) {
  const tagIds = [...childBrowsingTagIds, ...excludedTagIds];
  return Prisma.sql`
    SELECT g."imageId" FROM "KnightsImageGate" g
    WHERE g."imageId" = ANY(${imageIds}::int[])
      AND g."skillCheckLasting" AND g."modReviewContent"
      AND NOT EXISTS (
        SELECT 1 FROM "TagsOnImageDetails" t
        WHERE t."imageId" = g."imageId" AND NOT t."disabled" AND t."tagId" = ANY(${tagIds}::int[])
      )`;
}

type Query = (sql: Prisma.Sql) => Promise<{ imageId: number }[]>;

export async function gateKept(
  imageIds: number[],
  excludedTagIds: number[],
  query: Query = (sql) => dbRead.$queryRaw(sql)
) {
  if (!imageIds.length) return new Set<number>();
  const rows = await query(buildGateKeptSql(imageIds, excludedTagIds));
  return new Set(rows.map((r) => r.imageId));
}

/** Parses the private excluded-tag list (comma-separated integers; blank is empty). Throws on anything else. */
export function parseExcludedTagIds(raw: string) {
  const ids = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(Number);
  if (!ids.every((id) => Number.isInteger(id) && id > 0))
    throw new Error('excluded tag ids: comma-separated positive integers only');
  return ids;
}
