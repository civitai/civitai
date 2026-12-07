import {
  CSAM_REPORT_LISTED_IMAGE_IDS_SQL,
  heldItemImageSql,
  sharedFileHeldImageSql,
} from '@civitai/shared/held-media';
import { moderatorWithheldSql } from '@civitai/shared/retracted-media-tier';
import { sql } from 'kysely';
import type { RoleUser } from '../access';
import { dbWrite } from '../db';
import { holdsCsamReview } from '../held-media';

const INT4_MAX = 2_147_483_647;

/**
 * The CSAM legs of the refusal for the "Image" row aliased `i`: in CSAM review or blocked as CSAM,
 * listed on a CsamReport, sharing its stored file with a held row or a CSAM-review moderator delete,
 * or `withheld` (the moderator-withheld rule). The first three are each a subset of that rule, kept so
 * a regression there still refuses (Mod Lead ruling, defence in depth). May be NULL for a clean row.
 */
export function csamLegsSql(withheld: string): string {
  return `(${heldItemImageSql('i')}
      OR (i.id)::text IN (${CSAM_REPORT_LISTED_IMAGE_IDS_SQL})
      OR ${sharedFileHeldImageSql('i')}
      OR ${withheld})`;
}

/**
 * 🔴 The ids the Lab will not show to `user`: an image in CSAM review or blocked as CSAM, one listed on
 * a CsamReport, one whose stored file is held through another row, one the moderator views withhold,
 * or one whose owner is deleted (a deleted owner's image is never served). The CSAM legs are
 * item-level only, never the owner's; a holder of the CSAM review grant is spared them.
 *
 * Read on the primary, so a flag set a moment ago already refuses. An id past int4, or with no "Image"
 * row (a deleted image may still be listed or in review elsewhere), is refused too.
 */
export async function csamRefused(user: RoleUser, imageIds: number[]): Promise<Set<number>> {
  const bad = imageIds.filter((id) => !(Number.isSafeInteger(id) && id > 0 && id <= INT4_MAX));
  const ids = imageIds.filter((id) => !bad.includes(id));
  if (!ids.length) return new Set(bad);
  // The CSAM review grant lifts the CSAM legs only, never the deleted-owner one.
  const csam = holdsCsamReview(user)
    ? 'false'
    : csamLegsSql(moderatorWithheldSql('i', { csamReview: false }));
  const { rows } = await sql<{ id: number }>`
    SELECT i.id FROM "Image" i
    WHERE i.id = ANY(${ids}::int[]) AND NOT COALESCE(
      ${sql.raw(csam)}
      OR EXISTS (SELECT 1 FROM "User" u WHERE u.id = i."userId" AND u."deletedAt" IS NOT NULL),
      false
    )
  `.execute(dbWrite);
  // An allow-list: an id is shown only when its row exists and nothing holds it.
  const allowed = new Set(rows.map((r) => Number(r.id)));
  return new Set([...bad, ...ids.filter((id) => !allowed.has(id))]);
}
