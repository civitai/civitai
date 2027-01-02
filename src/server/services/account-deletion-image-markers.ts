import { dbWrite } from '~/server/db/client';
import { PRIOR_INGESTION_KEY, minusPriorKeysSql } from '~/server/utils/image-removal-mode';

/** Where the clear runs: the primary by default, or the caller's transaction. */
export type MarkerClearClient = {
  $executeRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<number>;
};

/**
 * 🔴 Strips the grace-block breadcrumbs off rows a MODERATION path is blocking right now.
 *
 * The breadcrumbs are what tells an account-deletion grace block from a moderator's: both write
 * `blockedFor = 'moderated'`. Left on, a moderated row still reads as grace-blocked.
 *
 * Its own leaf module because `image.service`, which builds caches at import time, is a caller.
 *
 * Takes ids OR a userId, matching the two shapes the block sites have. Not both — a call with
 * neither, or a call with an empty id list, is a no-op rather than a table-wide UPDATE.
 * `"metadata" - key` leaves a NULL metadata NULL, so this never materialises `{}` on a row that
 * had nothing.
 */
export async function clearAccountDeletionImageMarkers(
  target: { ids: number[]; userId?: undefined } | { userId: number; ids?: undefined },
  client: MarkerClearClient = dbWrite
) {
  // Two statements rather than one with an interpolated predicate: the scope of a destructive
  // UPDATE stays literal in the source, so neither shape can be widened by a value.
  //
  // `("metadata" -> key) IS NOT NULL` and not `->>`: for a JSON null the arrow returns the JSON
  // null (not SQL NULL) while the double-arrow returns SQL NULL, so `->>` would walk past a
  // breadcrumb spelled `null` and leave it in place. Same divergence that made the two readers of
  // this key disagree; here the wider reading is the correct one — strip whatever is there.
  if (target.ids !== undefined) {
    if (!target.ids.length) return 0;
    return client.$executeRaw`
      UPDATE "Image"
      SET "metadata" = "metadata"${minusPriorKeysSql}
      WHERE id = ANY(${target.ids})
        AND ("metadata" -> ${PRIOR_INGESTION_KEY}::text) IS NOT NULL
    `;
  }
  return client.$executeRaw`
    UPDATE "Image"
    SET "metadata" = "metadata"${minusPriorKeysSql}
    WHERE "userId" = ${target.userId}
      AND ("metadata" -> ${PRIOR_INGESTION_KEY}::text) IS NOT NULL
  `;
}
