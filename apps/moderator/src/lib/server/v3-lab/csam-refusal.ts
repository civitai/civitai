import {
  CSAM_REPORT_LISTED_IMAGE_IDS_SQL,
  heldItemImageSql,
  sharedFileHeldImageSql,
} from '@civitai/shared/held-media';
import { sql } from 'kysely';
import type { RoleUser } from '../access';
import { dbWrite } from '../db';
import { holdsCsamReview } from '../held-media';

const INT4_MAX = 2_147_483_647;

/**
 * 🔴 The ids the Lab will not show to `user`: an image in CSAM review or blocked as CSAM, one listed on
 * a CsamReport, or one whose stored file is held through another row. Item-level only, never the
 * owner's (no owner-level CSAM gating). A holder of the CSAM review grant sees them all.
 *
 * Read on the primary, so a flag set a moment ago already refuses. An id past int4, or with no "Image"
 * row (a deleted image may still be listed or in review elsewhere), is refused too.
 */
export async function csamRefused(user: RoleUser, imageIds: number[]): Promise<Set<number>> {
  const bad = imageIds.filter((id) => !(Number.isSafeInteger(id) && id > 0 && id <= INT4_MAX));
  const ids = imageIds.filter((id) => !bad.includes(id));
  if (holdsCsamReview(user) || !ids.length) return new Set(bad);
  const { rows } = await sql<{ id: number }>`
    SELECT i.id FROM "Image" i
    WHERE i.id = ANY(${ids}::int[]) AND NOT COALESCE(
      ${sql.raw(heldItemImageSql('i'))}
      OR (i.id)::text IN (${sql.raw(CSAM_REPORT_LISTED_IMAGE_IDS_SQL)})
      OR ${sql.raw(sharedFileHeldImageSql('i'))},
      false
    )
  `.execute(dbWrite);
  // An allow-list: an id is shown only when its row exists and nothing holds it.
  const allowed = new Set(rows.map((r) => Number(r.id)));
  return new Set([...bad, ...ids.filter((id) => !allowed.has(id))]);
}
