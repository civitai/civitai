import { Prisma } from '@prisma/client';
import { childBrowsingTagIds } from '@civitai/shared';
import { heldPHashTwinSql } from '@civitai/shared/held-media';
import { dbRead } from '~/server/db/client';

// The view evaluates per row: join it through unnest, never `= ANY`, and keep batches small.
const GATE_BATCH = 100;

/**
 * The ids among `imageIds` the selector may pick, read from "KnightsImageGate" (see image-gate.ts
 * for the columns). No gate row means not kept; images with an enabled child-browsing tag or a
 * private excluded tag are not kept either.
 */
export function buildGateKeptSql(imageIds: number[], excludedTagIds: number[]) {
  const tagIds = [...childBrowsingTagIds, ...excludedTagIds];
  return Prisma.sql`
    SELECT g."imageId" FROM unnest(${imageIds}::int[]) AS u(id)
    JOIN "KnightsImageGate" g ON g."imageId" = u.id
    WHERE g."skillCheckLasting" AND g."modReviewContent"
      AND NOT EXISTS (
        SELECT 1 FROM "TagsOnImageDetails" t
        WHERE t."imageId" = g."imageId" AND NOT t."disabled" AND t."tagId" = ANY(${tagIds}::int[])
      )`;
}

/**
 * The ids among `imageIds` whose pHash a held image has (`heldPHashTwinSql`). One statement per run:
 * the held hashes are computed once per statement. The OFFSET 0 keeps "Image" a primary-key probe per
 * id; without it the planner pushes the test onto a scan of all of "Image".
 */
export const buildPHashTwinSql = (imageIds: number[]) => Prisma.sql`
  SELECT u.id AS "imageId" FROM unnest(${imageIds}::int[]) AS u(id)
  CROSS JOIN LATERAL (SELECT i."pHash" FROM "Image" i WHERE i.id = u.id OFFSET 0) img
  WHERE ${Prisma.raw(heldPHashTwinSql('img'))}`;

type Query = (sql: Prisma.Sql) => Promise<{ imageId: number }[]>;

/** `buildGateKeptSql` in batches, then without any copy of a held image's bytes (`buildPHashTwinSql`). */
export async function gateKept(
  imageIds: number[],
  excludedTagIds: number[],
  query: Query = (sql) => dbRead.$queryRaw(sql)
) {
  const kept = new Set<number>();
  for (let i = 0; i < imageIds.length; i += GATE_BATCH)
    for (const r of await query(
      buildGateKeptSql(imageIds.slice(i, i + GATE_BATCH), excludedTagIds)
    ))
      kept.add(r.imageId);
  if (kept.size) for (const r of await query(buildPHashTwinSql([...kept]))) kept.delete(r.imageId);
  return kept;
}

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
