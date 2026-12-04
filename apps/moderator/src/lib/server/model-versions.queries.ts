import { sql } from 'kysely';
import { dbRead } from '$lib/server/db';

export type BaseModel = {
  modelVersionId: number;
  modelId: number;
  modelName: string | null;
  versionName: string | null;
  baseModel: string | null;
};

/** Model and version names for a set of version ids, in one query. Catches its own failure and
 *  answers an empty map: every caller treats a missing name as "show the id" rather than an error. */
export async function resolveModelVersions(ids: number[]): Promise<Map<number, BaseModel>> {
  const unique = [...new Set(ids)];
  if (!unique.length) return new Map();
  try {
    const rows = await dbRead
      .selectFrom('ModelVersion as mv')
      .innerJoin('Model as m', 'm.id', 'mv.modelId')
      .select([
        'mv.id as modelVersionId',
        'm.id as modelId',
        'm.name as modelName',
        'mv.name as versionName',
        sql<string | null>`mv."baseModel"`.as('baseModel'),
      ])
      .where('mv.id', 'in', unique)
      .execute();
    return new Map(rows.map((r) => [r.modelVersionId, r]));
  } catch (e) {
    console.error('[model-versions] name lookup failed', e);
    return new Map();
  }
}
