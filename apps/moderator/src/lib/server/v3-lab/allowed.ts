import { sql } from 'kysely';
import { dbWrite } from '../db';

/**
 * 🔴 The ids `label_store.v3_allowed` passes, read on the primary so a hold placed a moment ago
 * already refuses. The one allow-list every V3 surface uses (CSAM legs, owner holds, minors, POI);
 * nothing here restates any leg of it.
 *
 * Fail-closed: until the routine exists every id is refused, so the Lab cannot submit before its
 * gate is applied. Without EXECUTE on it the query throws, which sends nothing either.
 */
export async function v3AllowedIds(imageIds: number[]): Promise<Set<number>> {
  if (!imageIds.length) return new Set();
  const { rows: gate } = await sql<{ present: boolean }>`
    SELECT to_regprocedure('label_store.v3_allowed(integer)') IS NOT NULL AS present
  `.execute(dbWrite);
  if (!gate[0]?.present) return new Set();
  const { rows } = await sql<{ id: number }>`
    SELECT id FROM unnest(${imageIds}::int[]) AS id WHERE label_store.v3_allowed(id) IS TRUE
  `.execute(dbWrite);
  return new Set(rows.map((r) => Number(r.id)));
}
