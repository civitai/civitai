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
const INT4_MAX = 2_147_483_647;

/** Whether `label_store.v3_route` exists yet. Absent, every id is refused. */
export async function v3RoutePresent(): Promise<boolean> {
  const { rows } = await sql<{ present: boolean }>`
    SELECT to_regprocedure('label_store.v3_route(text,text)') IS NOT NULL AS present
  `.execute(dbWrite);
  return !!rows[0]?.present;
}

export async function routedToGeneral(imageIds: number[]): Promise<Set<number>> {
  // An id past int4 names no image; it is refused, not allowed to fail the whole request.
  const ids = imageIds.filter((id) => Number.isSafeInteger(id) && id > 0 && id <= INT4_MAX);
  if (!ids.length || !(await v3RoutePresent())) return new Set();
  const { rows } = await sql<{ id: number }>`
    SELECT id FROM unnest(${ids}::int[]) AS id
    WHERE label_store.v3_route('image', id::text) = 'general'
  `.execute(dbWrite);
  return new Set(rows.map((r) => Number(r.id)));
}
