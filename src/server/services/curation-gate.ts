import { Prisma } from '@prisma/client';
import { childBrowsingTagIds } from '@civitai/shared';
import { heldPHashTwinSql } from '@civitai/shared/held-media';
import { dbRead } from '~/server/db/client';
import { chunkIds } from '~/utils/array-helpers';

// The view evaluates per row: probed by id it is cheap, but `= ANY` or an EXISTS inside a larger
// query makes the planner evaluate far more of it. Join it through unnest, in small batches.
const GATE_BATCH = 100;

type Query = (sql: Prisma.Sql) => Promise<{ imageId: number }[]>;

/**
 * The ids among `imageIds` with a "KnightsImageGate" row matching `where` (columns:
 * apps/knights/src/lib/server/image-gate.ts).
 */
const buildGateSql = (imageIds: number[], where: Prisma.Sql) => Prisma.sql`
  SELECT g."imageId" FROM unnest(${imageIds}::int[]) AS u(id)
  JOIN "KnightsImageGate" g ON g."imageId" = u.id
  WHERE ${where}`;

export async function readGate(
  imageIds: number[],
  where: Prisma.Sql,
  query: Query = (sql) => dbRead.$queryRaw(sql)
) {
  const matched = new Set<number>();
  for (const batch of chunkIds(imageIds, GATE_BATCH))
    for (const r of await query(buildGateSql(batch, where))) matched.add(r.imageId);
  return matched;
}

/**
 * What the selector may pick. No gate row means not kept; images with an enabled child-browsing tag
 * or a private excluded tag are not kept either.
 */
function gateKeptWhere(excludedTagIds: number[]) {
  const tagIds = [...childBrowsingTagIds, ...excludedTagIds];
  return Prisma.sql`g."skillCheckLasting" AND g."modReviewContent"
      AND NOT EXISTS (
        SELECT 1 FROM "TagsOnImageDetails" t
        WHERE t."imageId" = g."imageId" AND NOT t."disabled" AND t."tagId" = ANY(${tagIds}::int[])
      )`;
}

/**
 * The ids among `imageIds` whose pHash a held image has (`heldPHashTwinSql`). The held hashes are
 * built once per statement. The OFFSET 0 keeps "Image" a primary-key probe per id; without it the
 * planner pushes the test onto a scan of all of "Image".
 */
export const buildPHashTwinSql = (imageIds: number[]) => Prisma.sql`
  SELECT u.id AS "imageId" FROM unnest(${imageIds}::int[]) AS u(id)
  CROSS JOIN LATERAL (SELECT i."pHash" FROM "Image" i WHERE i.id = u.id OFFSET 0) img
  WHERE ${Prisma.raw(heldPHashTwinSql('img'))}`;

export const gateKept = (
  imageIds: number[],
  excludedTagIds: number[],
  query: Query = (sql) => dbRead.$queryRaw(sql)
) => readGate(imageIds, gateKeptWhere(excludedTagIds), query);

/**
 * The ids among `imageIds` that are not images (video, audio). The gate's content rules and the
 * head are image-only, so the selector excludes these from auto-feature on purpose (counted as
 * `videoExcluded`) rather than letting them fail the gate unnamed.
 */
export async function nonImageIds(
  imageIds: number[],
  query: Query = (sql) => dbRead.$queryRaw(sql)
) {
  if (!imageIds.length) return new Set<number>();
  const rows = await query(Prisma.sql`
    SELECT id AS "imageId" FROM "Image"
    WHERE id = ANY(${imageIds}::int[]) AND type::text <> 'image'`);
  return new Set(rows.map((r) => r.imageId));
}

/**
 * Parses the private excluded-tag list: comma-separated integers, or `none` for configured with no
 * exclusions. Unset or blank is null (unconfigured). Throws on anything else.
 */
export function parseExcludedTagIds(raw: string | undefined) {
  if (raw?.trim().toLowerCase() === 'none') return [];
  const ids = (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(Number);
  if (!ids.every((id) => Number.isInteger(id) && id > 0))
    throw new Error("excluded tag ids: comma-separated positive integers, or 'none'");
  return ids.length ? ids : null;
}
