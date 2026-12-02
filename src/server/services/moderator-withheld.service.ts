import { moderatorWithheldSql } from '@civitai/shared/retracted-media-tier';
import { TRPCError } from '@trpc/server';
import type { DB } from '@civitai/db-schema/kysely';
import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import * as z from 'zod';
import { NsfwLevel } from '~/server/common/enums';
import { kyselyWrite } from '~/server/db/kyselyDb';
import { throwAuthorizationError } from '~/server/utils/errorHandling';

export const WITHHELD_LOOSENING_REFUSED = 'Not ruled on here. Ask a lead.';

/**
 * Whether rating an image `next` over `current` loosens it: a lower level, or a first rating of an
 * unrated image (0), which locks a level the scan then keeps. Blocked never loosens.
 * `loosensImageLevelSql` is the same rule in SQL; change the two together.
 */
export const loosensImageLevel = (current: number, next: number) =>
  next !== NsfwLevel.Blocked && (current === 0 || next < current);

/** `loosensImageLevel` over a level column, for a guard inside a write. */
export function loosensImageLevelSql(next: number, currentColumn: string) {
  if (!Number.isInteger(next)) throw new Error(`Bad level: ${next}`);
  if (!/^[a-z_][a-z0-9_]*\."[a-zA-Z]+"$/.test(currentColumn))
    throw new Error(`Bad column: ${currentColumn}`);
  return next === NsfwLevel.Blocked
    ? 'false'
    : `(${currentColumn} = 0 OR ${next} < ${currentColumn})`;
}

/**
 * A moderator's CSAM grant as a trusted caller (the moderator app) forwards it to a token route.
 * Fails closed: only `true` (in a JSON body) or `'true'` (in a query string) is the grant.
 */
export const forwardedCsamGrantInBody = z
  .unknown()
  .optional()
  .transform((value) => value === true);
export const forwardedCsamGrantInQuery = z
  .unknown()
  .optional()
  .transform((value) => value === 'true');

/**
 * The ids among `imageIds` that `moderatorWithheldSql` withholds from a moderator without the
 * `csamReports` grant (`csamReview`). Primary: a flag or report the replica has not seen yet would
 * otherwise be missed. A failed read throws, so a caller refuses rather than writes.
 */
export async function withheldImageIds(
  imageIds: number[],
  { csamReview }: { csamReview: boolean },
  db: Kysely<DB> = kyselyWrite
): Promise<Set<number>> {
  if (csamReview || !imageIds.length) return new Set();
  const { rows } = await sql<{ id: number }>`
    SELECT i.id FROM "Image" i
    WHERE i.id = ANY(${imageIds}::int[]) AND ${sql.raw(moderatorWithheldSql('i', { csamReview }))}
  `.execute(db);
  return new Set(rows.map((r) => r.id));
}

/**
 * `NOT moderatorWithheldSql` for the image `imageId` names (a column or an id), for the WHERE of a
 * loosening write to another table: read in the write itself, so an image withheld after the
 * caller's check is left as it is.
 */
export function notWithheldImageSql(
  imageId: string | number,
  { csamReview }: { csamReview: boolean }
): string {
  if (
    typeof imageId === 'number'
      ? !Number.isInteger(imageId)
      : !/^(?:(?:\w+|"\w+")\.)?"\w+"$/.test(imageId)
  )
    throw new Error(`Bad image id: ${imageId}`);
  return `NOT EXISTS (SELECT 1 FROM "Image" wi WHERE wi.id = ${imageId} AND ${moderatorWithheldSql(
    'wi',
    { csamReview }
  )})`;
}

/** Refuses a moderator's loosening write on any image withheld from them, all or nothing. */
export async function assertMayLoosenImages(
  imageIds: number[],
  { csamReview }: { csamReview: boolean },
  db?: Kysely<DB>
) {
  const withheld = await withheldImageIds(imageIds, { csamReview }, db);
  if (!withheld.size) return;
  throw new TRPCError({
    code: 'FORBIDDEN',
    message: `${WITHHELD_LOOSENING_REFUSED} Nothing was changed: ${[...withheld].join(', ')}.`,
  });
}

/** A moderator goes through `assertMayLoosenImages`. Anyone else is refused, without a reason,
 *  only for an image withheld from a moderator without the grant. */
export async function assertMayLoosenImagesAs(
  imageIds: number[],
  { isModerator, csamReview }: { isModerator?: boolean; csamReview: boolean }
) {
  if (isModerator) return assertMayLoosenImages(imageIds, { csamReview });
  if ((await withheldImageIds(imageIds, { csamReview: false })).size)
    throw throwAuthorizationError();
}
