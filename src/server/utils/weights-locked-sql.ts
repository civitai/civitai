import { Prisma } from '@prisma/client';
import { ModelVersionFlag } from '~/shared/constants/model-version-flags.constants';

/**
 * The version is weights-locked, in SQL. A literal, not a bind parameter, so the planner can match
 * the partial index "ModelVersion_weightsLocked_idx", whose predicate is this expression exactly.
 */
export const weightsLockedSql = (alias: 'lv' | 'mv' | 'ov') =>
  Prisma.raw(`(${alias}.flags & ${ModelVersionFlag.WeightsLocked}) <> 0`);
