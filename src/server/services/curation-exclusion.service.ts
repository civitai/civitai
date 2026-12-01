import { Prisma } from '@prisma/client';
import { dbWrite } from '~/server/db/client';
import { FLIPT_FEATURE_FLAGS, readFliptBoolean } from '~/server/flipt/client';

/**
 * Keeps images out of the auto-feature candidate pool, so the job never picks them. It does not
 * unfeature an image already in the collection. Rows live in "CurationExclusion" (raw SQL only;
 * the model is `@no-type`). Append-only: undo stamps `undoneAt`.
 */
export const AUTO_FEATURE_SURFACE = 'auto-feature';

/**
 * Read once per auto-feature run. True: filter (and, once a selector exists, pre-empt). False: the
 * kill, nothing filtered, so every excluded image is back in the pool that run. Null (Flipt down,
 * key missing): existing exclusions keep filtering, so an outage never re-features an image.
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

type Query = (sql: Prisma.Sql) => Promise<{ imageId: number }[]>;

/**
 * `candidates` without those with an active exclusion, unless `flag` is false (the kill). Reads the
 * primary: replica lag must not let an exclusion written just before a run miss it.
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
