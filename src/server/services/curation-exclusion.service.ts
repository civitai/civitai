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

/** Stamps `undoneAt` on the active exclusions on `surface`: only `imageIds`, or every one. */
export const buildUndoSql = (surface: string, imageIds: number[] | 'all') => Prisma.sql`
  UPDATE "CurationExclusion" SET "undoneAt" = now()
  WHERE surface = ${surface} AND "undoneAt" IS NULL
  ${imageIds === 'all' ? Prisma.empty : Prisma.sql`AND "imageId" = ANY(${imageIds}::int[])`}
  RETURNING "imageId"`;

/** Records exclusions; an image that already has an active one on `surface` is left as it is. */
export const buildInsertSql = (surface: string, policy: string, imageIds: number[]) => Prisma.sql`
  INSERT INTO "CurationExclusion" (surface, "imageId", policy)
  SELECT ${surface}, id, ${policy} FROM unnest(${imageIds}::int[]) AS id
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
