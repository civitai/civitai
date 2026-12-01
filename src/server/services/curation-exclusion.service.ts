import { Prisma } from '@prisma/client';
import { dbWrite } from '~/server/db/client';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';

/**
 * Keeps images out of the auto-feature candidate pool. Rows live in "CurationExclusion" (raw SQL
 * only; the model is `@no-type`). One flag governs both halves: off, nothing is applied AND nothing
 * is filtered, so turning it off (or a 0% rollout) puts every excluded image back in the pool on
 * the next candidate read.
 */
export const AUTO_FEATURE_SURFACE = 'auto-feature';

export const isAutoFeatureExclusionOn = () =>
  isFlipt(FLIPT_FEATURE_FLAGS.CURATION_EXCLUSION_AUTO_FEATURE);

/** `NOT EXISTS` an active exclusion on `surface` for the image `imageId` names. */
export const notExcludedSql = (surface: string, imageId: Prisma.Sql) => Prisma.sql`
  NOT EXISTS (
    SELECT 1 FROM "CurationExclusion" x
    WHERE x.surface = ${surface} AND x."imageId" = ${imageId} AND x."undoneAt" IS NULL
  )`;

/** Inserts one row per image without an active exclusion; returns the ids it applied. */
export const buildApplySql = (surface: string, policy: string, imageIds: number[]) => Prisma.sql`
  INSERT INTO "CurationExclusion" (surface, "imageId", policy)
  SELECT ${surface}, id, ${policy} FROM unnest(${imageIds}::int[]) AS id
  ON CONFLICT (surface, "imageId") WHERE "undoneAt" IS NULL DO NOTHING
  RETURNING "imageId"`;

/** Stamps `undoneAt` on the active exclusions on `surface` (all of them, or only `imageIds`). */
export const buildUndoSql = (surface: string, imageIds?: number[]) => Prisma.sql`
  UPDATE "CurationExclusion" SET "undoneAt" = now()
  WHERE surface = ${surface} AND "undoneAt" IS NULL
  ${imageIds ? Prisma.sql`AND "imageId" = ANY(${imageIds}::int[])` : Prisma.empty}
  RETURNING "imageId"`;

/**
 * What decides which candidates to exclude. Not wired yet: the scoring head and where it runs are
 * still open, so the job ships with `noSelector` and applies nothing.
 */
export type ExclusionSelector = () => Promise<{ policy: string; imageIds: number[] } | null>;
export const noSelector: ExclusionSelector = async () => null;

export async function runCurationExclusion(select: ExclusionSelector) {
  if (!(await isAutoFeatureExclusionOn())) return { reason: 'flag-off' as const };
  const selection = await select();
  if (!selection) return { reason: 'no-selector' as const };
  if (!selection.imageIds.length) return { applied: 0, selected: 0 };
  const rows = await dbWrite.$queryRaw<{ imageId: number }[]>(
    buildApplySql(AUTO_FEATURE_SURFACE, selection.policy, selection.imageIds)
  );
  return { applied: rows.length, selected: selection.imageIds.length };
}

export async function undoCurationExclusions(imageIds?: number[]) {
  const rows = await dbWrite.$queryRaw<{ imageId: number }[]>(
    buildUndoSql(AUTO_FEATURE_SURFACE, imageIds)
  );
  return { undone: rows.length };
}
