import {
  CSAM_REPORT_LISTED_IMAGE_IDS_SQL,
  csamSignalImageSql,
  heldImageKnownSql,
  heldImageSql,
  heldItemImageSql,
  unreadableImageSql,
} from './held-media';
import { NsfwLevel } from './browsing-levels';
import { csamInBlockedForSql } from './csam-blocked-for';
import { heldUrlSql, reportListedUrlSql } from './held-url';
import { blockedForSignal, type BlockedForPatterns, type ScannerVerdict } from './media-signals';

/** Whether the retracted-media routes may serve the "Image" row aliased `image` at all, to anyone:
 *  it is blocked, or scanned with its url refused by the CDN, that url the row's alone and its file
 *  not held (`heldUrlSql` with `owners: false`). Without `cdnLeg`, the refusal must come from someone
 *  other than the owner unpublishing its post, not by a delete a case keeps, and the row must carry no
 *  CSAM mark of its own. Held media (`heldImageSql`) is excluded: the held-media route and the
 *  moderator app's held leg serve it. Who among moderators may see it is `moderatorWithheldSql`'s
 *  call. */
export function retractedImageWhereSql(image: string, { cdnLeg = false } = {}): string {
  return `(
    ${retractedEligibleSql(image, cdnLeg)}
    AND NOT ${heldImageKnownSql(image)}
  )`;
}

/** `retractedImageWhereSql` with held media let through unless it is held for itself
 *  (`heldItemImageSql`): a held account's image the routes would serve if it were not held. */
function retractedOrOwnerHeldWhereSql(image: string, { cdnLeg = false } = {}): string {
  return `(
    ${retractedEligibleSql(image, cdnLeg)}
    AND NOT COALESCE(${heldItemImageSql(image)}, false)
  )`;
}

function retractedEligibleSql(image: string, cdnLeg: boolean): string {
  if (!/^[a-z_][a-z0-9_]*$/i.test(image)) throw new Error(`Bad table alias: ${image}`);
  const refused = scannedRefusedSql(image);
  if (cdnLeg) return `(${image}.ingestion = 'Blocked' OR ${refused})`;
  // Without the leg, only a refusal a moderator's pull of its post explains, and no CSAM mark of
  // the row's own.
  return `(${image}.ingestion = 'Blocked' OR (
    ${refused}
    AND ${postPulledSql(image)}
    AND NOT COALESCE(${heldItemImageSql(image)}, false)
    AND NOT COALESCE(${csamSignalImageSql(image)}, false)
  ))`;
}

/** A scanned row whose url the CDN refuses, with no held file and nothing but this row behind it,
 *  on no post a case keeps for deletion. */
function scannedRefusedSql(image: string): string {
  return `(
      ${image}.ingestion = 'Scanned'
      AND EXISTS (
        SELECT 1 FROM "ImageCdnAccess" ca
        WHERE ca.url = ${image}."url" AND ca.state IN ('Denied', 'Retracted')
      )
      AND NOT ${heldUrlSql(`${image}."url"`, { owners: false })}
      -- Bytes are per url, the checks per row: another row's signal would not reach this one, so the
      -- url must be this row's alone, with no deleted or taken-down copy behind it either.
      AND NOT EXISTS (SELECT 1 FROM "Image" so WHERE so.url = ${image}."url" AND so.id <> ${image}.id)
      AND NOT EXISTS (SELECT 1 FROM "ImageCdnModeratorDelete" sd WHERE sd.url = ${image}."url")
      AND NOT EXISTS (SELECT 1 FROM "ImageCdnShopTakedown" st WHERE st.url = ${image}."url")
      AND NOT EXISTS (
        SELECT 1 FROM "Post" kp
        WHERE kp.id = ${image}."postId"
          AND kp.metadata ->> 'unpublishedReason' = '${PENDING_DELETE_REASON}'
      )
    )`;
}

// `POST_PENDING_DELETE_REASON` in @civitai/db-queries, which imports this package.
const PENDING_DELETE_REASON = 'pending-delete';

/** Its post was unpublished by someone other than its owner, and not by a delete a case keeps: what
 *  makes cdn-access refuse a scanned image's url (`desiredPostAccess` in the main app's cdn-access
 *  service), less the kept delete, which stays refused. */
function postPulledSql(image: string): string {
  return `EXISTS (
      SELECT 1 FROM "Post" pp
      WHERE pp.id = ${image}."postId" AND pp."publishedAt" IS NULL
        AND pp.metadata ? 'unpublishedAt'
        AND pp.metadata ->> 'unpublishedBy' IS DISTINCT FROM pp."userId"::text
        AND pp.metadata ->> 'unpublishedBy' IS NOT NULL
        AND pp.metadata ->> 'unpublishedReason' IS DISTINCT FROM '${PENDING_DELETE_REASON}'
    )`;
}

/**
 * The rows a retracted-media read answers this moderator from. Any moderator gets what the routes
 * would serve were no owner held (`retractedOrOwnerHeldWhereSql`), so a held owner cannot be told
 * apart. On a route with a held leg (`heldLeg`), a moderator with the CSAM grant also gets all held
 * media, and any other moderator media held for itself, drawn as restricted.
 */
export function moderatorMediaWhereSql(
  image: string,
  {
    cdnLeg = false,
    csamReview,
    heldLeg,
  }: { cdnLeg?: boolean; csamReview: boolean; heldLeg: boolean }
): string {
  const openable = retractedOrOwnerHeldWhereSql(image, { cdnLeg });
  if (csamReview)
    return heldLeg
      ? `(${retractedImageWhereSql(image, { cdnLeg })} OR ${heldImageKnownSql(image)})`
      : openable;
  return heldLeg ? `(${openable} OR COALESCE(${heldItemImageSql(image)}, false))` : openable;
}

/** At most this many other rows on a url `csamRestrictedSql` and `urlSiblingsSql` read; a url that
 *  reaches it is refused (`siblingsServable`). */
export const URL_SIBLING_CAP = 50;

/**
 * The CSAM marks read off one "Image" row aliased `image` itself: in the CSAM queue or blocked as
 * CSAM (`heldItemImageSql`), or a CSAM hash, hold, vote or scan flag
 * (`csamSignalImageSql`). Nothing about its owner, post, model or the entities it appears on, and no
 * minor signal, is here.
 */
function csamRowSql(image: string): string {
  return `(
    COALESCE(${heldItemImageSql(image)}, false)
    OR ${csamSignalImageSql(image)}
  )`;
}

/**
 * Whether the "Image" row aliased `image` sits on a url retracted by an upgraded deny. An upgraded
 * deny may have capped a hold on a row since deleted, which nothing here can see, so its url stays
 * with the CSAM grant. An outright retraction stamps both times from one expression in one INSERT,
 * so they are equal; an upgrade keeps the earlier deny time. Anything but equal, NULL included,
 * reads as upgraded.
 */
function upgradedRetractionSql(image: string): string {
  if (!/^[a-z_][a-z0-9_]*$/i.test(image) || image.toLowerCase() === 'ua')
    throw new Error(`Bad table alias: ${image}`);
  return `(EXISTS (
    SELECT 1 FROM "ImageCdnAccess" ua WHERE ua.url = ${image}."url" AND ua.state = 'Retracted'
      AND ua."retractedAt" IS DISTINCT FROM ua."deniedAt"
  ))`;
}

/**
 * The review-batch tier rule, not the moderator views' (`moderatorWithheldSql`).
 * Whether the "Image" row aliased `image` is kept to moderators cleared for CSAM review: it, or
 * one of the first `URL_SIBLING_CAP` other rows on its url, carries a CSAM signal in Postgres
 * (`csamRowSql`); it is listed on a CSAM report; its bytes (by url or pHash copy) are reported or
 * held; or the file is held (`heldUrlSql` with `owners: false`). Nothing about
 * an owner, post or model is here, and neither is a minor signal alone: any moderator may see those.
 * `blockedFor` text and the scanner's labels, of this row and of `urlSiblingsSql`'s rows, are read by the caller.
 */
export function csamRestrictedSql(image: string): string {
  if (!/^[a-z_][a-z0-9_]*$/i.test(image) || CSAM_RESTRICTED_ALIASES.has(image.toLowerCase()))
    throw new Error(`Bad table alias: ${image}`);
  return buildCsamRestrictedSql(image);
}

function buildCsamRestrictedSql(image: string): string {
  const id = `${image}.id`;
  const url = `${image}."url"`;
  const sibling = csamRowSql('cs');
  return `COALESCE((
    ${csamRowSql(image)}
    OR EXISTS (
      SELECT 1 FROM (
        SELECT * FROM "Image" cs WHERE cs.url = ${url} AND cs.id <> ${id} LIMIT ${URL_SIBLING_CAP}
      ) cs
      WHERE COALESCE(${sibling}, true)
    )
    OR (${id})::text IN (${CSAM_REPORT_LISTED_IMAGE_IDS_SQL})
    OR ${reportListedUrlSql(url)}
    OR ${heldUrlSql(url, { exceptImageId: `${image}."id"`, owners: false })}
  ), true)`;
}

/**
 * Whether the "Image" row aliased `image` carries a CSAM mark that keeps a moderated or tos block's
 * media from its owner: csam on the row (`csamRowSql` or its block reasons) or on another row on its
 * url, a CSAM-review moderator delete on the url that no verified report covers (`heldUrlSql`,
 * `owners: false`), reported bytes (`reportListedUrlSql`, less this row's own listing), or
 * `URL_SIBLING_CAP` or more other rows on the url (the rows past the cap go unread). NULL reads as
 * marked.
 *
 * Unlike `moderatorWithheldSql`, the row's own listing on a CSAM report does not count, on purpose:
 * an owner keeps seeing their own report-listed media. Nor does an owner-level hold.
 */
export function ownerCsamMarkedSql(image: string): string {
  // Lower case only: it is spliced unquoted, so a mixed-case alias would name another relation.
  if (!/^[a-z_][a-z0-9_]*$/.test(image) || OWNER_CSAM_MARKED_ALIASES.has(image))
    throw new Error(`Bad table alias: ${image}`);
  return buildOwnerCsamMarkedSql(image);
}

function buildOwnerCsamMarkedSql(image: string): string {
  const marked = (row: string) => `(
    ${csamRowSql(row)}
    OR ${csamBlockedForSql(row)}
  )`;
  const siblings = (alias: string) =>
    `SELECT * FROM "Image" ${alias} WHERE ${alias}.url = ${image}."url" AND ${alias}.id <> ${image}.id LIMIT ${URL_SIBLING_CAP}`;
  return `COALESCE((
    ${marked(image)}
    OR EXISTS (SELECT 1 FROM (${siblings('os')}) os WHERE COALESCE(${marked('os')}, true))
    OR (SELECT count(*) FROM (${siblings('oc')}) oc) >= ${URL_SIBLING_CAP}
    OR ${heldUrlSql(`${image}."url"`, { owners: false })}
    OR ${reportListedUrlSql(`${image}."url"`, { exceptImageId: `${image}."id"` })}
  ), true)`;
}

const OWNER_CSAM_MARKED_ALIASES = new Set(
  [...buildOwnerCsamMarkedSql('i').matchAll(/(?:FROM|JOIN) "\w+" (\w+)/g)]
    .map((m) => m[1].toLowerCase())
    // Derived-table and function aliases the pattern above does not see.
    .concat(['mw_reason', 'rl_e', 'le', 'listed', 'rl_ids'])
);

/**
 * Whether the "Image" row aliased `image` is withheld from a moderator without the CSAM grant, in
 * every moderator view (lists, actions, the retracted-media routes). Withheld when it or any other
 * row on its url is in the CSAM queue, blocked as CSAM (anywhere in its comma list of block
 * reasons), or carries a CSAM hash block or a CSAM vote; when it or its url is listed on a CSAM
 * report; or when a moderator deleted a copy on its url for CSAM review that no verified report
 * covers. Postgres only: no scanner read, so a scanner outage withholds nothing. `'false'` for a
 * moderator with the grant. A NULL reads as withheld.
 */
export function moderatorWithheldSql(
  image: string,
  { csamReview }: { csamReview: boolean }
): string {
  assertModeratorWithheldAlias(image);
  return csamReview ? 'false' : buildModeratorWithheldSql(image);
}

/**
 * The first leg of `moderatorWithheldSql` that withholds the row aliased `image`, as text (a
 * `ModeratorWithheldLeg`), or NULL when it is not withheld. A NULL leg reads as that leg, as in
 * the rule itself, so this is non-NULL exactly when `moderatorWithheldSql` is true.
 */
export function moderatorWithheldLegSql(
  image: string,
  { csamReview }: { csamReview: boolean }
): string {
  assertModeratorWithheldAlias(image);
  if (csamReview) return 'NULL::text';
  return `CASE ${moderatorWithheldLegs(image)
    .map(([leg, sql]) => `WHEN COALESCE(${sql}, true) THEN '${leg}'`)
    .join(' ')} END`;
}

export type ModeratorWithheldLeg = 'on-row' | 'url-sibling' | 'CsamReport' | 'held-url';

function assertModeratorWithheldAlias(image: string) {
  if (!/^[a-z_][a-z0-9_]*$/i.test(image) || MODERATOR_WITHHELD_ALIASES.has(image.toLowerCase()))
    throw new Error(`Bad table alias: ${image}`);
}

/**
 * Whether a write of level `next` over the level of the "Image" row aliased `image` must keep the
 * row's level instead: the write lowers it and `moderatorWithheldSql` withholds the row (a NULL reads
 * as withheld). `unrated` says what a write over an unrated row (0) is. `'loosens'`: a person's
 * rating, which locks a level the scan then keeps; Blocked never loosens. `'first-rating'`: the
 * scan's recompute (`next` a column), whose first rating stands, or a row on a held url would stay
 * unrated, hidden by the hold.
 */
export function keepsWithheldLevelSql(
  image: string,
  opts: { csamReview: boolean } & (
    | { unrated: 'loosens'; next: number }
    | { unrated: 'first-rating'; next: string }
  )
): string {
  const current = `${image}."nsfwLevel"`;
  let lowers: string;
  if (opts.unrated === 'loosens') {
    if (!Number.isInteger(opts.next)) throw new Error(`Bad level: ${opts.next}`);
    if (opts.next === NsfwLevel.Blocked) return 'false';
    lowers = `(${current} = 0 OR ${opts.next} < ${current})`;
  } else {
    if (!/^[a-z_][a-z0-9_]*\."[a-zA-Z]+"$/.test(opts.next))
      throw new Error(`Bad column: ${opts.next}`);
    lowers = `${opts.next} <= ${current}`;
  }
  return `(${lowers} AND ${moderatorWithheldSql(image, { csamReview: opts.csamReview })})`;
}

/**
 * `NOT moderatorWithheldSql` for the row an UPDATE of an unaliased "Image" writes, read in the write
 * itself so an image withheld after the caller's check is left as it is. The row is read through
 * `(SELECT "Image".*) i`: a self-join would read the statement's snapshot instead.
 */
export function notWithheldTargetSql({ csamReview }: { csamReview: boolean }): string {
  return `NOT (SELECT ${moderatorWithheldSql('i', { csamReview })} FROM (SELECT "Image".*) i)`;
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

/** Whether `row."blockedFor"`, a comma list of block reasons, names CSAM anywhere in it. NULL reads false. */
export function csamBlockedForSql(row: string): string {
  return csamInBlockedForSql(`${row}."blockedFor"`);
}

function moderatorWithheldLegs(image: string): [ModeratorWithheldLeg, string][] {
  const marked = (row: string) => `(
    COALESCE(${heldItemImageSql(row)}, false)
    OR ${csamBlockedForSql(row)}
    OR ${csamSignalImageSql(row, { scanFlag: false, hold: false })}
  )`;
  return [
    ['on-row', marked(image)],
    [
      'url-sibling',
      `EXISTS (
      SELECT 1 FROM "Image" mw WHERE mw.url = ${image}."url" AND mw.id <> ${image}.id AND ${marked(
        'mw'
      )}
    )`,
    ],
    ['CsamReport', reportListedUrlSql(`${image}."url"`)],
    ['held-url', heldUrlSql(`${image}."url"`, { owners: false })],
  ];
}

function buildModeratorWithheldSql(image: string): string {
  return `COALESCE((
    ${moderatorWithheldLegs(image)
      .map(([, sql]) => sql)
      .join('\n    OR ')}
  ), true)`;
}

const MODERATOR_WITHHELD_ALIASES = new Set(
  [...buildModeratorWithheldSql('i').matchAll(/(?:FROM|JOIN) "\w+" (\w+)/g)].map((m) =>
    m[1].toLowerCase()
  )
);

/** The aliases `csamRestrictedSql` declares after a quoted table name, which its caller's alias must
 *  not shadow. */
const CSAM_RESTRICTED_ALIASES = new Set(
  [...buildCsamRestrictedSql('i').matchAll(/(?:FROM|JOIN) "\w+" (\w+)/g)].map((m) =>
    m[1].toLowerCase()
  )
);

export type UrlSibling = { id: number; blockedFor: string | null; unreadable: boolean };

/**
 * The other "Image" rows on the url of the row aliased `image`, as a JSON array of
 * `UrlSibling`, at most `URL_SIBLING_CAP` of them.
 */
export function urlSiblingsSql(image: string): string {
  if (!/^[a-z_][a-z0-9_]*$/i.test(image) || image.toLowerCase() === 'us')
    throw new Error(`Bad table alias: ${image}`);
  return `COALESCE((
    SELECT json_agg(json_build_object(
      'id', us.id, 'blockedFor', us."blockedFor", 'unreadable', ${unreadableImageSql('us')}
    )) FROM (
      SELECT us.id, us."blockedFor", us.ingestion FROM "Image" us
      WHERE us.url = ${image}."url" AND us.id <> ${image}.id
      LIMIT ${URL_SIBLING_CAP}
    ) us
  ), '[]'::json)`;
}

/**
 * Whether no row in `siblings` (`urlSiblingsSql`) keeps the shared url from a moderator without the
 * CSAM grant: the list is under `URL_SIBLING_CAP`, every row has finished its scan, `isSignal`
 * holds for no row's `blockedFor`, and the scanner marks none. An unreadable scanner refuses.
 */
export async function siblingsServable(
  siblings: UrlSibling[],
  isSignal: (blockedFor: string | null) => boolean,
  readVerdicts: (imageIds: number[]) => Promise<Map<number, ScannerVerdict> | null>
): Promise<boolean> {
  if (
    siblings.length >= URL_SIBLING_CAP ||
    siblings.some((s) => s.unreadable !== false || isSignal(s.blockedFor))
  )
    return false;
  if (!siblings.length) return true;
  const verdicts = await readVerdicts(siblings.map((s) => s.id));
  if (!verdicts) return false;
  return siblings.every((s) => {
    const v = verdicts.get(s.id);
    return v === 'clear' || v === 'none';
  });
}

/**
 * For review-batch routing. The two columns a read selects for the "Image" row aliased `image`, as SQL:
 * `restricted` (`csamRestrictedSql`, or a url retracted by an upgraded deny) and `siblings`
 * (`urlSiblingsSql`). Constants for a moderator cleared for CSAM review, who is never refused on them.
 */
export function retractedAccessColumnsSql(image: string, { csamReview }: { csamReview: boolean }) {
  if (csamReview) return { restricted: 'false', siblings: "'[]'::json" };
  return {
    restricted: `(${csamRestrictedSql(image)} OR ${upgradedRetractionSql(image)})`,
    siblings: urlSiblingsSql(image),
  };
}

export type RetractedAccessRow = {
  blockedFor: string | null;
  restricted: boolean;
  siblings: UrlSibling[];
};

/**
 * For review-batch routing. Whether a moderator without the CSAM grant may see an eligible row read with
 * `retractedAccessColumnsSql`: not restricted, no `blockedFor` signal (`blockedForSignal`, where a
 * minor reason alone is none), the scanner's CSAM label on neither the row
 * (`readVerdict`) nor its url's other rows, and `siblingsServable`. A verdict that could not be read
 * (null) refuses. The scanner is read only for a row Postgres has not refused.
 */
export async function retractedViewable(
  row: RetractedAccessRow,
  {
    patterns,
    readVerdict,
    readVerdicts,
  }: {
    patterns: BlockedForPatterns | null;
    readVerdict: () => Promise<ScannerVerdict | null>;
    readVerdicts: (imageIds: number[]) => Promise<Map<number, ScannerVerdict> | null>;
  }
): Promise<boolean> {
  const isSignal = (blockedFor: string | null) => blockedForSignal(blockedFor, patterns);
  if (row.restricted || isSignal(row.blockedFor)) return false;
  const verdict = await readVerdict();
  if (verdict !== 'clear' && verdict !== 'none') return false;
  return siblingsServable(row.siblings, isSignal, readVerdicts);
}
