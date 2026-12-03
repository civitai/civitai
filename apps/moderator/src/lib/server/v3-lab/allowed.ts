import { sql } from 'kysely';
import { dbWrite } from '../db';

/**
 * 🔴 The ids `label_store.v3_route` routes to 'general', read on the primary so a hold placed a
 * moment ago already refuses. The one gate every V3 surface uses. Any other answer, including a
 * class added later, is refused.
 *
 * Fail-closed: until the routine exists every id is refused, so the Lab cannot submit before its
 * gate is applied. Without EXECUTE on it the query throws, which sends nothing either.
 */
export async function v3AllowedIds(imageIds: number[]): Promise<Set<number>> {
  if (!imageIds.length) return new Set();
  const { rows: gate } = await sql<{ present: boolean }>`
    SELECT to_regprocedure('label_store.v3_route(text,text)') IS NOT NULL AS present
  `.execute(dbWrite);
  if (!gate[0]?.present) return new Set();
  const { rows } = await sql<{ id: number }>`
    SELECT id FROM unnest(${imageIds}::int[]) AS id
    WHERE label_store.v3_route('image', id::text) = 'general'
  `.execute(dbWrite);
  return new Set(rows.map((r) => Number(r.id)));
}
