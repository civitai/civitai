import { sql, type Expression, type ExpressionBuilder, type SqlBool } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import {
  heldPHashTwinProbeSql,
  heldPHashTwinSql,
  ownerHeldImageSql,
} from '@civitai/shared/held-media';
import { minorSafetyBannedOwnerSql, postHeldImageSql } from '@civitai/shared/held-url';
import { GRACE_PRIOR_NEEDS_REVIEW_KEY } from '@civitai/shared/account-deletion-grace';
import { PERSON_REVIEW_FLAGS } from '@civitai/shared/image-review-types';
import {
  imageNotCsamHeld,
  imageNotPersonFlagged,
  modReviewContent as modReviewContentFromTables,
  noOpenImagePull,
  noOpenImageReport,
  SERVABLE_IMAGE_CONTENT_MARKER,
  servableImage as servableImageFromTables,
  servableImageContent as servableImageContentFromTables,
} from '@civitai/db/knights';
import { inlineSql, offlineDb } from './offline-sql';
import {
  gateExclusions,
  minorSignalLevel,
  minorSignalScan,
  skillCheckExclusion,
} from './skill-check/exclusions';

type Joined = DB & { img: DB['Image']; p: DB['Post'] };
type Builder = ExpressionBuilder<Joined, 'img' | 'p'>;

/**
 * The columns of "KnightsImageGate", one row per image on a post: image eligibility for the Knights role, each column
 * one combined answer, none saying why an image is out. The open-report check on a single image still reads ImageReport
 * and Report directly. Every column but `sweepServable` and `modReviewContent` implies `servable`; `modReviewContent`
 * implies `sweepServable`. A new column goes last: CREATE OR REPLACE VIEW only appends.
 *
 * Two readers: the Knights role, and the main app's read role for the auto-feature selector
 * (`src/server/services/curation-gate.ts`, migration 20271231192000). Keep the view WHERE-free with
 * only imageId and boolean columns, or mark it security_barrier.
 */
export const IMAGE_GATE_COLUMNS = [
  'servable',
  'sweepServable',
  'skillCheckEligible',
  'skillCheckLasting',
  'modReviewContent',
] as const;
export type ImageGateColumn = (typeof IMAGE_GATE_COLUMNS)[number];

/** A hold on the image's post, model or owner. Only ever ANDed in: it narrows every column and loosens none. */
const notHeldByPostOrOwner = (): Expression<SqlBool>[] => [
  sql<SqlBool>`NOT ${sql.raw(postHeldImageSql('img'))}`,
  sql<SqlBool>`NOT ${sql.raw(minorSafetyBannedOwnerSql('img'))}`,
];
const narrowed =
  (column: (eb: Builder) => Expression<SqlBool>) =>
  (eb: Builder): Expression<SqlBool> =>
    eb.and([column(eb), ...notHeldByPostOrOwner()]);

/**
 * An open scan label item, in any lane, with a scan flag that reads the image as photographic. Knights columns only:
 * `sweepServable` and `modReviewContent` leave it out, so the sweeps do not close a question for it.
 */
export const OPEN_REALISTIC_FLAG_SQL = `EXISTS (
    SELECT 1 FROM "ScanLabelItem" rf_si
    WHERE rf_si."imageId" = img.id AND rf_si.status = 'open'
      AND EXISTS (
        SELECT 1 FROM "ScanLabelFlag" rf_sf
        WHERE rf_sf."itemId" = rf_si.id AND lower(rf_sf.snapshot -> 'animeRecognition' ->> 'label') = 'real'
      ))`;
const servedToKnights =
  (column: (eb: Builder) => Expression<SqlBool>) =>
  (eb: Builder): Expression<SqlBool> =>
    eb.and([column(eb), sql<SqlBool>`NOT ${sql.raw(OPEN_REALISTIC_FLAG_SQL)}`]);

/**
 * What each column answers, read from the tables themselves. "KnightsImageGate" is this, compiled
 * (`imageGateViewSql`). The moderator app keeps reading the tables directly; the main app reads the
 * view only for the auto-feature selector (see Two readers above).
 */
export const imageGateColumns: Record<ImageGateColumn, (eb: Builder) => Expression<SqlBool>> = {
  servable: narrowed(servedToKnights(servableImageFromTables)),
  sweepServable: narrowed(servableImageContentFromTables),
  skillCheckEligible: narrowed(
    servedToKnights((eb) =>
      eb.and([servableImageFromTables(eb), ...gateExclusions(false).map((clause) => clause(eb))])
    )
  ),
  skillCheckLasting: narrowed(
    servedToKnights((eb) =>
      eb.and([servableImageFromTables(eb), ...gateExclusions(true).map((clause) => clause(eb))])
    )
  ),
  modReviewContent: narrowed(modReviewContentFromTables),
};

/** The SELECT behind "KnightsImageGate", its parameters written in. A NULL answer reads as false. */
export function imageGateViewSql(): string {
  return inlineSql(
    offlineDb()
      .selectFrom('Image as img')
      .innerJoin('Post as p', 'p.id', 'img.postId')
      .select((eb) => [
        'img.id as imageId',
        ...IMAGE_GATE_COLUMNS.map((column) =>
          sql<boolean>`COALESCE(${imageGateColumns[column](eb)}, false)`.as(column)
        ),
      ])
      .compile()
  );
}

/** `legs` ANDed, as SQL over `img` alone, its parameters written in. */
function imagePredicateSql(legs: (eb: Builder) => Expression<SqlBool>[]): string {
  const text = inlineSql(
    offlineDb()
      .selectFrom('Image as img')
      .innerJoin('Post as p', 'p.id', 'img.postId')
      .select((eb) => eb.and(legs(eb)).as('passes'))
      .compile()
  );
  const match = /^select (.*) as "passes" from /s.exec(text);
  if (!match) throw new Error(`Unexpected compiled SQL: ${text}`);
  // The view has no Post join.
  if (/"p"\.|\bp\./.test(match[1])) throw new Error(`Reads the post: ${match[1]}`);
  return match[1];
}

/**
 * `imageNotPersonFlagged`, and no minor or real-person review (`PERSON_REVIEW_FLAGS`), as SQL over `img`. The label
 * store's `training_examples` view reads this, written into its migration between the generated markers;
 * `label-store-flags.test.ts` fails if that copy differs.
 */
export function labelStoreImageFlagsSql(): string {
  // A grace block (the owner deleted their account) moves needsReview into metadata; the review still stands.
  const priorReview = sql<string | null>`img.metadata ->> ${sql.lit(GRACE_PRIOR_NEEDS_REVIEW_KEY)}`;
  return imagePredicateSql((eb) => [
    ...imageNotPersonFlagged(eb),
    eb.or([
      eb('img.needsReview', 'is', null),
      eb('img.needsReview', 'not in', PERSON_REVIEW_FLAGS),
    ]),
    eb.or([eb(priorReview, 'is', null), eb(priorReview, 'not in', PERSON_REVIEW_FLAGS)]),
  ]);
}

/**
 * What `training_examples` reads: the gate's CSAM and minor legs and its post/owner hold legs, plus three it does not
 * read (the owner leg for any block, `minorSignalLevel`, a pHash twin of a held image). True when none holds the image.
 * Written into the label store migration like `labelStoreImageFlagsSql`. With `probe`, every leg that reads the CSAM
 * report listings or the pHash twins probes them per image (`labelStoreV3HeldSql`).
 */
export function labelStoreHeldSql({ probe = false } = {}): string {
  return imagePredicateSql((eb) => [
    ...imageNotCsamHeld({ probe }),
    // The gate's owner leg skips an AiNotVerified block, which the gate refuses on its own; this view does not.
    sql<SqlBool>`NOT ${sql.raw(ownerHeldImageSql('img'))}`,
    ...LABEL_STORE_EXCLUSIONS.map((name) => skillCheckExclusion(name)(eb, { probe })),
    minorSignalScan(eb),
    minorSignalLevel(eb),
    sql<SqlBool>`NOT ${sql.raw((probe ? heldPHashTwinProbeSql : heldPHashTwinSql)('img'))}`,
    ...notHeldByPostOrOwner(),
  ]);
}

/** `labelStoreHeldSql` for V3's one-image router (`label_store.v3_image_held`), probing per image. */
export const labelStoreV3HeldSql = () => labelStoreHeldSql({ probe: true });

export const LABEL_STORE_EXCLUSIONS = [
  'csam-signal',
  'reported-image',
  'minor-or-poi-model',
  'text-scan-hold',
];

/**
 * `column` of "KnightsImageGate" for `img`. Carries the JIT marker: the view still runs the CSAM subplans.
 * OFFSET 0 keeps the EXISTS a subplan run per outer image (Image and Post primary-key probes). Without it Postgres may
 * plan a semi join that scans all of Image and Post on every call; `image-gate.pglite.test.ts` pins the subplan.
 */
export const imageGate = (column: ImageGateColumn) =>
  sql<SqlBool>`${sql.raw(SERVABLE_IMAGE_CONTENT_MARKER)} EXISTS (
    SELECT 1 FROM "KnightsImageGate" g WHERE g."imageId" = img.id AND g.${sql.raw(
      `"${column}"`
    )} OFFSET 0
  )`;

/** `servableImage`, through the gate. Expects `Image as img` joined to `Post as p`. */
export const servableImage = (_eb: Builder) => imageGate('servable');

/** `servableImageContent`, through the gate. */
export const servableImageContent = (_eb: Builder) => imageGate('sweepServable');

/** `servableImageForSweeps`, through the gate: the content half and a post published by now. */
export const servableImageForSweeps = (eb: Builder) =>
  eb.and([
    imageGate('sweepServable'),
    eb('p.publishedAt', 'is not', null),
    eb('p.publishedAt', '<', sql<Date>`(now() AT TIME ZONE 'utc')`),
  ]);

/** `modReviewEligibleImage`, through the gate: the content half and no open report on the image. */
export const modReviewEligibleImage = (_eb: Builder) =>
  sql<SqlBool>`(${imageGate('modReviewContent')} AND ${noOpenImageReport})`;

/**
 * `servableImage` for a yes/no question or an Acolyte pair: the gate, and no open pull of the image (`noOpenImagePull`).
 * Only those two read the pull; the rating feed does not, and the sweeps read `servableImageForSweeps` on purpose, so a
 * pull hides questions until a moderator decides rather than closing them (the stale sweep still closes one that ages out).
 */
export const yesNoServableImage = (eb: Builder) => eb.and([imageGate('servable'), noOpenImagePull]);
