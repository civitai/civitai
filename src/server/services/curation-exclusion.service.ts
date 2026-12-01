import { Prisma } from '@prisma/client';
import { dbWrite } from '~/server/db/client';
import { FLIPT_FEATURE_FLAGS, readFliptBoolean } from '~/server/flipt/client';

export const AUTO_FEATURE_SURFACE = 'auto-feature';

/**
 * Null (Flipt down, key missing) keeps filtering, so an outage never re-features an excluded
 * image; only an explicit false is the kill.
 */
export const readAutoFeatureExclusionFlag = () =>
  readFliptBoolean(FLIPT_FEATURE_FLAGS.CURATION_EXCLUSION_AUTO_FEATURE);

const buildActiveSql = (surface: string, imageIds: number[]) => Prisma.sql`
  SELECT "imageId" FROM "CurationExclusion"
  WHERE surface = ${surface} AND "undoneAt" IS NULL AND "imageId" = ANY(${imageIds}::int[])`;

/**
 * Stamps `undoneAt` on the active exclusions on `surface`: only `imageIds`, or every one; with
 * `policy`, only that policy's rows. 'all' requires a policy, so a rollback of one policy cannot
 * undo the others'.
 */
export function buildUndoSql(surface: string, imageIds: number[], policy?: string): Prisma.Sql;
export function buildUndoSql(surface: string, imageIds: 'all', policy: string): Prisma.Sql;
export function buildUndoSql(surface: string, imageIds: number[] | 'all', policy?: string) {
  if (imageIds === 'all' && !policy) throw new Error("undo of 'all' requires a policy");
  return Prisma.sql`
  UPDATE "CurationExclusion" SET "undoneAt" = now()
  WHERE surface = ${surface} AND "undoneAt" IS NULL
  ${imageIds === 'all' ? Prisma.empty : Prisma.sql`AND "imageId" = ANY(${imageIds}::int[])`}
  ${policy === undefined ? Prisma.empty : Prisma.sql`AND policy = ${policy}`}
  RETURNING "imageId"`;
}

/** The ids among `imageIds` whose `policy` exclusion on `surface` a moderator undid. */
export const buildUndoneSql = (surface: string, policy: string, imageIds: number[]) => Prisma.sql`
  SELECT DISTINCT "imageId" FROM "CurationExclusion"
  WHERE surface = ${surface} AND policy = ${policy} AND "undoneAt" IS NOT NULL
    AND "imageId" = ANY(${imageIds}::int[])`;

/**
 * Records exclusions. An image with an active row on `surface` is left as it is, and so is one that
 * `policy` already excluded once: an undo sticks, even while the flag stays on and the same policy
 * would pre-empt it again.
 */
export const buildInsertSql = (surface: string, policy: string, imageIds: number[]) => Prisma.sql`
  INSERT INTO "CurationExclusion" (surface, "imageId", policy)
  SELECT ${surface}, u.id, ${policy} FROM unnest(${imageIds}::int[]) AS u(id)
  WHERE NOT EXISTS (
    SELECT 1 FROM "CurationExclusion" e
    WHERE e.surface = ${surface} AND e."imageId" = u.id AND e.policy = ${policy}
  )
  ON CONFLICT (surface, "imageId") WHERE "undoneAt" IS NULL DO NOTHING
  RETURNING "imageId"`;

type Query = (sql: Prisma.Sql) => Promise<{ imageId: number }[]>;

/**
 * `candidates` without those with an active exclusion, unless `flag` is false (the kill). Reads the
 * primary: replica lag must not let an exclusion written just before a run miss it. Only filters
 * candidates; an image already in the collection stays.
 */
export async function withoutExcluded<T extends { imageId: number }>(
  candidates: T[],
  flag: boolean | null,
  query: Query = (sql) => dbWrite.$queryRaw(sql)
) {
  if (flag === false || !candidates.length) return { candidates, excluded: 0 };
  const ids = candidates.map((c) => c.imageId);
  const active = new Set(
    (await query(buildActiveSql(AUTO_FEATURE_SURFACE, ids))).map((r) => r.imageId)
  );
  return { candidates: candidates.filter((c) => !active.has(c.imageId)), excluded: active.size };
}
