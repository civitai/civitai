import { Prisma } from '@prisma/client';

import { env } from '~/env/server';
import { CacheTTL } from '~/server/common/constants';
import { dbRead, dbWrite } from '~/server/db/client';
import { toPublicBlockManifest } from '~/server/schema/blocks/subscription.schema';
import {
  matureRatingsAllowed,
  ratingHiddenByBrowsingLevel,
  storeVisibleListingRowGate,
  type HiddenMatureRating,
  type MatureRatingsAllowed,
} from '~/server/services/blocks/app-listing-store-gate';
import { allBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import type { StoreVisibilityScope } from '~/server/services/app-blocks-flag';
import { narrowStoreScope } from '~/shared/utils/store-visibility-scope';
import type {
  AppListingVisibility,
  ListingAudienceFloor,
  RestrictedListingAudience,
} from '~/shared/utils/app-listing-visibility';
import {
  restrictedAudienceForViewer,
  VISIBILITY_ELIGIBLE_LISTING_STATUSES,
  visibilitiesVisibleToForStatus,
} from '~/shared/utils/app-listing-visibility';
// The MANUAL-APPLY `visibility` column is read ONLY through this guard, which uses raw SQL:
// the field is `// @no-type` and therefore absent from the generated client entirely. See its
// module header for the production 500 that forced that.
import {
  VISIBILITY_READ_DEGRADED_EVENT,
  readListingVisibility,
  readListingVisibilityMany,
  readListingVisibilityManyForRender,
} from '~/server/services/blocks/app-listing-visibility.service';
import { tokenScopeMaskToList } from '~/shared/constants/token-scope.constants';
import type {
  StoreGridItem,
  GetAppListingDetailInput,
  ListAllListingsForModerationInput,
  ListAppListingsInput,
  ListingActionsRunSource,
  ListingCard,
  ListingCardKindData,
  ListingCreatorChip,
  ListingDetail,
  ListingDetailKindData,
  ListingForkOf,
  ListingKind,
  ListingSort,
  SubListingCard,
} from '~/server/schema/blocks/app-listing-read.schema';
import {
  cardOpenCount,
  listingReviewCount,
  recommendRollup,
  type CardOpenCountSource,
} from '~/server/services/blocks/app-listing-card-stats';
import {
  LISTING_SCREENSHOT_WIDTH,
  listingCoverUrl,
  listingCoverVideoUrl,
  listingIconUrl,
  listingMediaEdgeUrl,
} from '~/server/services/blocks/listing-media-url';
import {
  listingMediaImageSelect,
  listingSocialImage,
  MODERATOR_REVIEW_MEDIA,
  projectListingMedia,
  SFW_PUBLIC_MEDIA,
  type ListingMediaView,
  type ListingSocialImage,
} from '~/server/services/blocks/listing-media-audience';
import {
  readListingRedMediaManyForRender,
  type ListingRedMediaImages,
} from '~/server/services/blocks/listing-media-split.service';
import {
  hydrateSubListingCards,
  subListingStoreArmWhere,
} from '~/server/services/blocks/app-sub-listing-store.service';
import { isAppSubListingId } from '~/shared/constants/app-sub-listing.constants';
import { idsInSlugOrder } from '~/server/services/blocks/store-slug-order';
import { logToAxiom } from '~/server/logging/client';
import { noteDegradedRead } from '~/server/services/blocks/degraded-read-log';
// The MANUAL-APPLY `source_repo_url` column is read ONLY through this guard — never via
// `listingHydrateSelect`, which the public `/apps` GRID shares. See its module header.
import {
  isMissingColumnError,
  readListingSourceRepoUrl,
} from '~/server/services/blocks/app-listing-source-repo.service';
// The no-type `issue_tracker_url` column, raw SQL only — see its module header.
import { readListingIssueTrackerUrlForRender } from '~/server/services/blocks/app-listing-issue-tracker.service';
import {
  actionsRunSourceBlockId,
  readLiveActionsRunSourceForListing,
} from '~/server/services/blocks/actions-run-source.service';
// The MANUAL-APPLY `is_beta` / `beta_message` columns are read ONLY through this guard —
// never via `listingHydrateSelect` or `moderationListingSelect`, for the same reason. See
// its module header.
import {
  BETA_NOT_SET,
  readListingBetaForRender,
  readListingBetaManyForRender,
  type ListingBetaRead,
} from '~/server/services/blocks/app-listing-beta.service';
// Fork opt-in + provenance: no-type (stripped) columns, read through raw SQL only.
import {
  readListingForkProvenanceForRender,
  resolveForkAttribution,
} from '~/server/services/blocks/app-fork.service';
// The moderator-set Official flag: a no-type (stripped) column, read through raw SQL only.
import {
  readListingOfficialForRender,
  readListingOfficialManyForRender,
} from '~/server/services/blocks/app-listing-official.service';
import { bustCacheTag, queryCache } from '~/server/utils/cache-helpers';
// The cache TAG NAMES live in a dependency-free LEAF module, never here — a router
// that must `await import()` this service cannot name a constant exported from it
// without making that lazy import graph-inert. See that module's header.
import {
  APP_LISTING_CATALOG_TAG,
  APP_LISTING_RECOMMEND_MEAN_TAG,
} from '~/server/services/blocks/app-listing-cache.constants';
import { reviewUserChipSelect } from '~/server/selectors/review-user-chip.selector';
import { mayOrderNearPrivateMediaUrl } from '~/server/services/apps/shared-private-media-urls';
import { openToken, sealToken } from '~/server/utils/sealed-token';
import type { ReviewSubmitterChip } from '~/components/Apps/unifiedReviewRow';

/**
 * App Store Listings (W13) — P2a UNIFIED STORE READ PATH service.
 *
 * Serves the unified `/apps` store over BOTH kinds (`onsite` AppBlocks +
 * `offsite` external/connect apps) from the durable `AppListing` record. This is
 * the `AppListing`-backed twin of `block-registry.service`'s
 * `listAvailable` / `getAppDetail`; it MIRRORS that path's shape (approved-only
 * WHERE, public-allowlist projection, keyset cursor pagination, Bayesian sort,
 * red-only maturity gate) but reads the new tables.
 *
 * DARK / parallel-run: nothing here is on the LIVE `/apps` surface — the UI
 * still reads the AppBlock path. These procs are wired ALONGSIDE it behind the
 * SAME mod-segmented App Blocks flag (see the router). The read-path CUTOVER +
 * its dedicated `appListings` flag are later PRs.
 *
 * TODO(W13 cutover): introduce a dedicated `appListings` Flipt flag at the
 * read-path cutover so listings can widen independently of the block runtime GA
 * (which is separately HELD). Reusing `app-blocks-enabled` here keeps P2a dark
 * without needing flipt-state creation before mods can even test.
 *
 * TODO(W13 pre-cutover): the icon/cover/screenshot URLs returned below render
 * creator-supplied imagery publicly. Two P1-audit prerequisites MUST land before
 * the flag widens to non-mods: (1) route MIGRATED bundle + AUTOGEN live-app
 * creator imagery through the real per-image NSFW ingestion scan (P1 stamped
 * them `Scanned` with an interim per-app contentRating level, which is per-app
 * not per-image); (2) decide/gate the mod-override attach-foreign-image path
 * (a private-image-exposure vector once rendered). Neither is fixed here — this
 * PR is dark and mod-only.
 */

// ---------------------------------------------------------------------------
// Sort-key encoding constants (mirror block-registry's Bayesian rating sort).
// ---------------------------------------------------------------------------

/**
 * Bayesian prior COUNT for the `top-rated` recommend sort — how many "average"
 * reviews a 0-review app is seeded with so a 1-review 100% app can't outrank a
 * many-review 95% app. (This mirrored the removed AppBlock 5-star rating sort's
 * `BAYES_MIN_REVIEWS`, which no longer exists — this constant is now the single
 * source for the store's shrinkage prior, with nothing to stay in step with.)
 */
export const LISTING_BAYES_PRIOR = 10;

// The recommend proportion is in [0,1]; scale to a zero-padded sortable integer.
// 1 * SCALE = 1_000_000 → 7 digits; pad to 9 for headroom (matches AppBlock).
const BAYES_SCORE_SCALE = 1_000_000;
const BAYES_SCORE_PAD = 9;
// Count padding for the `popular` key (and the `top-rated` tie-break that reuses it).
// 20 digits covers any non-negative 64-bit count.
const COUNT_PAD = 20;

/** Neutral fallback recommend rate when the store has no reviews yet (dark/empty). */
const DEFAULT_RECOMMEND_MEAN = 0.5;

// ---------------------------------------------------------------------------
// Keyset cursor (opaque base64url of `version␟sortKey␟id[␟mean]`). Mirrors block-registry.
// ---------------------------------------------------------------------------

const CURSOR_SEPARATOR = String.fromCharCode(31); // unit separator (\x1f)

/**
 * The sort-key ENCODING version a cursor was minted under. The cursor carries the RAW
 * sort key, and comparing it against a key of a different shape (another width or
 * component order) positions the page wrongly: rows are skipped or repeated. Bump this
 * whenever any `listingSortKeyExpr` / `subListingSortKeyExpr` key changes shape.
 *
 * A cursor of any other version — including the un-versioned cursors minted before this
 * field existed — decodes as "no cursor" and pages from the start, which is the safe
 * outcome while two versions serve the store side by side during a rollout.
 */
export const LISTING_CURSOR_VERSION = 'v2';

/**
 * Encode a keyset cursor. The `top-rated` sort PINS the global recommend mean
 * into the cursor (as the AppBlock rating sort pins its mean) so every page of a
 * paging session reuses page 1's mean — otherwise the 1h-cached mean could shift
 * mid-pagination and the keyset boundary would silently skip/duplicate a row.
 */
export function encodeListingCursor(
  sortKey: string,
  id: string,
  pinnedMean?: number
): string | undefined {
  const fields = [LISTING_CURSOR_VERSION, sortKey, id];
  if (pinnedMean != null) fields.push(String(pinnedMean));
  const raw = fields.join(CURSOR_SEPARATOR);
  // A sort key that could name orchestrator media (a sub-listing title, by name) is sealed, so
  // the cursor does not carry it. No sealing secret ends the listing there.
  if (mayOrderNearPrivateMediaUrl(sortKey)) return sealToken(raw, LISTING_CURSOR_SEAL);
  return Buffer.from(raw, 'utf8').toString('base64url');
}

/** The sealed form of a listing cursor (`sealToken`): `lsc.`, which base64url never holds. */
const LISTING_CURSOR_SEAL = { domain: 'app-listing-cursor', prefix: 'lsc' } as const;

export function decodeListingCursor(cursor: string | undefined): {
  cursorSortKey: string | null;
  cursorId: string | null;
  cursorMean: number | null;
} {
  const empty = { cursorSortKey: null, cursorId: null, cursorMean: null };
  if (!cursor) return empty;
  const sealed = cursor.startsWith(`${LISTING_CURSOR_SEAL.prefix}.`);
  let raw: string;
  if (sealed) {
    const opened = openToken(cursor, LISTING_CURSOR_SEAL);
    if (typeof opened !== 'string') return empty;
    raw = opened;
  } else {
    try {
      raw = Buffer.from(cursor, 'base64url').toString('utf8');
    } catch {
      return empty; // malformed → treat as first page (fail-open to a safe default)
    }
  }
  // Another encoding version (or none) → first page, never a comparison against a key of
  // a different shape. See `LISTING_CURSOR_VERSION`.
  const versionPrefix = `${LISTING_CURSOR_VERSION}${CURSOR_SEPARATOR}`;
  if (!raw.startsWith(versionPrefix)) return empty;
  const decoded = raw.slice(versionPrefix.length);
  const sep1 = decoded.indexOf(CURSOR_SEPARATOR);
  if (sep1 < 0) return empty;
  const sep2 = decoded.indexOf(CURSOR_SEPARATOR, sep1 + 1);
  const cursorId = sep2 < 0 ? decoded.slice(sep1 + 1) : decoded.slice(sep1 + 1, sep2);
  const meanField = sep2 < 0 ? '' : decoded.slice(sep2 + 1);
  const meanNum = meanField === '' ? NaN : Number(meanField);
  // The mean is a recommend PROPORTION in [0,1]; a crafted cursor could encode a
  // huge/negative value that flows unclamped into `round(score * SCALE)::bigint`
  // (int8 overflow → Postgres "bigint out of range" → 500). Only accept an
  // in-range proportion; anything else is treated as an invalid mean component
  // (dropped → the caller falls back to the freshly-computed global mean /
  // first-page behavior, matching the malformed-cursor fail-open).
  const cursorMean = Number.isFinite(meanNum) && meanNum >= 0 && meanNum <= 1 ? meanNum : null;
  const cursorSortKey = decoded.slice(0, sep1);
  // Such a key is only ever issued sealed (`encodeListingCursor`); in the clear it pages from
  // the start, like any other cursor the store would not issue.
  if (!sealed && mayOrderNearPrivateMediaUrl(cursorSortKey)) return empty;
  return {
    cursorSortKey,
    cursorId,
    cursorMean,
  };
}

// ---------------------------------------------------------------------------
// Pure projection helpers (exported for unit tests — no DB / env / network).
// ---------------------------------------------------------------------------

// The card's stats rules live in a pure module (no database, env or cache imports) so a test or
// another reader can use the exact functions without this module's import graph.
export {
  LISTING_RECOMMEND_PCT_MIN_REVIEWS,
  cardOpenCount,
  listingReviewCount,
  recommendRollup,
  type CardOpenCountSource,
} from '~/server/services/blocks/app-listing-card-stats';

/**
 * Re-assert (defense-in-depth) that an off-site `externalUrl` is an https URL
 * before it reaches the wire — so a bad row can never surface a `javascript:` /
 * `http:` Visit target to the P2b UI, even if a write-path validation regresses.
 * NB: the P2b UI must STILL render this link with `rel="noopener noreferrer"`.
 */
function safeExternalUrl(url: string | null | undefined): string | null {
  return url && /^https:\/\//i.test(url) ? url : null;
}

/**
 * RAW icon / cover URL builders, for the moderator review surfaces ONLY (the queue facts,
 * {@link listingQueueFacts}, and the review media, {@link listingReviewMedia}), which must show
 * what is attached. Public card and detail media go
 * through `projectListingMedia`, which gates each image for the viewer.
 */
const iconUrl = listingIconUrl;
const coverUrl = listingCoverUrl;

function creatorChip(
  user: { id: number; username: string | null; image: string | null } | null | undefined
): ListingCreatorChip | null {
  if (!user) return null;
  return { id: user.id, username: user.username ?? null, image: user.image ?? null };
}

/** True when the backing AppBlock manifest declares a launch page (Open vs Install). */
function manifestHasPage(manifest: unknown): boolean {
  return !!toPublicBlockManifest(manifest).hasPage;
}

/**
 * The already-public standalone origin for an ONSITE listing (no token/scope) —
 * the same `<slug>.<APPS_DOMAIN>` host the webhook validates the bundle's iframe
 * against. Shared by the card AND detail projections so their `liveUrl` for a
 * given slug can never drift. Both projections only compose this once the row
 * has passed the deploy-gate (list SQL + detail read), so the origin is live.
 */
function onsiteLiveUrl(slug: string): string {
  return `https://${slug}.${env.APPS_DOMAIN}`;
}

/**
 * The Prisma `select` for a hydrated listing row (shared by card + detail). Only
 * fields the public projection uses — the internal columns (status, ownership
 * beyond the chip, raw manifest internals) are never selected into a public DTO.
 */
export const listingHydrateSelect = {
  id: true,
  // Integer surrogate — projected into the detail DTO only (the comments thread
  // key). Harmless extra column for the card projection, which doesn't surface it.
  serialId: true,
  kind: true,
  slug: true,
  name: true,
  tagline: true,
  description: true,
  category: true,
  contentRating: true,
  externalUrl: true,
  connectClientId: true,
  // 🔴 `connectRequestedScopes` IS DELIBERATELY *NOT* HERE — it is spread in at the two
  // DETAIL call sites instead, the same pattern `status` and `revisionOfId` already use,
  // so the public `/apps` GRID this select backs is untouched.
  //
  // ⚠ An earlier draft of this PR did put it here, justified as "beside `connectClientId`,
  // which it shipped alongside in the same W13 block". That justification was FALSE and
  // the placement inherited its risk: the two columns are in DIFFERENT manual-apply
  // migrations sixteen days apart — `connect_client_id` in
  // `20260701120000_w13_p0_app_listing/`, `connect_requested_scopes` in
  // `20260717120000_w13_connect_scope_review/`, whose own header says "MANUAL APPLY … CI /
  // deploy does NOT run it" and "If that code ships before the columns exist, those
  // queries 500." Two migrations have two independent apply histories, so one column's
  // presence is no evidence about the other's. Selecting it here would have put the whole
  // public store grid behind a migration it never previously needed — the exact outcome
  // `sourceRepoUrl` records having MEASURED on a preview env ("5 smoke specs 500'd here").
  // The column IS applied in production (verified directly against `public.app_listings`);
  // that is a fact about prod, not about every environment.
  appBlockId: true,
  // The image columns the per-image visibility decision reads (`listing-media-audience`). They
  // are consumed server-side by `projectListingMedia`; no DTO field carries a level or a flag.
  icon: { select: listingMediaImageSelect },
  cover: { select: listingMediaImageSelect },
  user: { select: { id: true, username: true, image: true } },
  // The detail header's "Updated: <date>" meta line and the store card's "Updated …" line.
  updatedAt: true,
  // `installCount` is projected onto the DETAIL DTO (public REST consumers read it); it
  // is the public `popular` sort's tie-break (`listingPopularSortKey`).
  // `openCount` feeds the play count on the store CARD and on the DETAIL page, through
  // `cardOpenCount` on both, and is the `popular` sort's primary key. It is an
  // aggregate over the whole audience; the column is `Int NOT NULL DEFAULT 0`, so the
  // null-vs-zero decision is made in the projection, never here.
  metric: {
    select: { thumbsUpCount: true, thumbsDownCount: true, installCount: true, openCount: true },
  },
  // `currentVersionDeployedAt` powers the DEPLOY-GATE on the detail read (an
  // onsite listing whose backing block has never successfully deployed is
  // treated as unavailable). NULL ⇔ never-deployed; non-null ⇔ live (stays
  // available while a new version re-builds).
  // `approvedScopes` feeds the DETAIL DTO's pre-launch permission disclosure.
  // Projected onto the DETAIL only (see `scopes` in `projectListingDetail`); the
  // card deliberately does not carry it, for the same reason `sourceRepoUrl` is
  // detail-only — a grid tile has no room for the context that makes a
  // capability list readable.
  appBlock: { select: { manifest: true, currentVersionDeployedAt: true, approvedScopes: true } },
  screenshots: {
    where: { imageId: { not: null } },
    // Stable order: `id` tiebreaks rows with a tied `order` (default 0), which
    // would otherwise sort nondeterministically across requests.
    orderBy: [{ order: 'asc' }, { id: 'asc' }],
    select: { caption: true, image: { select: listingMediaImageSelect } },
  },
} satisfies Prisma.AppListingSelect;

export type HydratedListing = Prisma.AppListingGetPayload<{ select: typeof listingHydrateSelect }>;

function cardKindData(row: HydratedListing): ListingCardKindData {
  if (row.kind === 'offsite') {
    return {
      kind: 'offsite',
      externalUrl: safeExternalUrl(row.externalUrl),
    };
  }
  return {
    kind: 'onsite',
    appBlockId: row.appBlockId ?? null,
    hasPage: manifestHasPage(row.appBlock?.manifest),
    // Surfaced on the card so a client can link the onsite app without an N+1
    // detail fetch. Same derivation as the detail projection (shared helper).
    liveUrl: onsiteLiveUrl(row.slug),
  };
}

/**
 * One listing image as a MODERATOR review surface shows it: its display url, plus the image id
 * and level the review needs to hold an above-SFW image behind a click-to-reveal on civitai.com
 * (`ReviewMediaReveal`). Moderator-only — no public DTO carries a level.
 */
export type ListingReviewImage = {
  imageId: number;
  url: string;
  nsfwLevel: number;
  /**
   * A VIDEO cover's playable rendition (`url` is then its still), so the reviewer can see the
   * motion they approve; `null` (or absent) for every image.
   */
  videoUrl?: string | null;
};

/** The listing's icon and cover, and its civitai.red icon / cover overrides, for review. */
export type ListingReviewMedia = {
  icon: ListingReviewImage | null;
  cover: ListingReviewImage | null;
  redIcon: ListingReviewImage | null;
  redCover: ListingReviewImage | null;
};

export const NO_LISTING_REVIEW_MEDIA: ListingReviewMedia = {
  icon: null,
  cover: null,
  redIcon: null,
  redCover: null,
};

/** What a `/apps/review` queue row shows about the app's store listing. */
export type ListingQueueFacts = {
  /** {@link cardOpenCount}'s answer — a number for an on-site listing, `null` otherwise. */
  playCount: number | null;
  iconUrl: string | null;
  coverUrl: string | null;
  /** The same icon and cover with their levels, plus the civitai.red overrides. */
  reviewMedia: ListingReviewMedia;
};

/**
 * A queue / preview image as selected: `id` and `nsfwLevel` REQUIRED, so a select that drops the
 * level is a type error rather than an image the click-to-reveal shows unblurred (a missing
 * level would read as "not rated yet", which the reveal does not hold back).
 */
type QueueFactsImage =
  | { id: number; url: string | null; nsfwLevel: number; type: string }
  | null
  | undefined;

export type ListingQueueFactsSource = CardOpenCountSource & {
  icon?: QueueFactsImage;
  cover?: QueueFactsImage;
};

/** No listing to read — the two moderator queues project this for a row with none. */
export const NO_LISTING_QUEUE_FACTS: ListingQueueFacts = {
  playCount: null,
  iconUrl: null,
  coverUrl: null,
  reviewMedia: NO_LISTING_REVIEW_MEDIA,
};

/**
 * A review image from a row that selected `{ id, url, nsfwLevel }`, its url built by `toUrl` (the
 * same builder as the plain url beside it). `null` without an id or a url, so a select that
 * omitted the id yields no image rather than one keyed on nothing.
 */
function reviewImage(
  image: QueueFactsImage,
  toUrl: (image: { url: string | null; type: string }) => string | null
): ListingReviewImage | null {
  if (image?.id == null) return null;
  const url = toUrl(image);
  if (!url) return null;
  // `videoUrl` only for a video, so an image's review entry keeps its shape.
  const videoUrl = listingCoverVideoUrl(image);
  return { imageId: image.id, url, nsfwLevel: image.nsfwLevel, ...(videoUrl ? { videoUrl } : {}) };
}

/**
 * The review media of one listing: its icon and cover as `listing` carries them, and the
 * civitai.red overrides from `red` (`readListingRedMediaManyForRender`, keyed by listing id).
 * Shown as attached — the moderator sees, behind a reveal, what the store would gate.
 */
export function listingReviewMedia(
  listing: { icon?: QueueFactsImage; cover?: QueueFactsImage },
  red: ListingRedMediaImages | null | undefined
): ListingReviewMedia {
  const cover = (image: { url: string | null; type: string }) => coverUrl(image, null);
  return {
    icon: reviewImage(listing.icon, iconUrl),
    cover: reviewImage(listing.cover, cover),
    redIcon: reviewImage(red?.icon, iconUrl),
    redCover: reviewImage(red?.cover, cover),
  };
}

/**
 * One projection of a listing → the three facts both moderator review queues show.
 *
 * 🔴 IT GOES THROUGH `cardOpenCount` RATHER THAN READING `metric.openCount`, because the
 * obvious `metric?.openCount ?? null` is wrong in BOTH directions: it renders the literal
 * `0` an off-site listing's `NOT NULL DEFAULT 0` column carries, and it over-nulls an
 * on-site listing with no metric row yet, which is a genuine `0`. The store card and the
 * review row must not answer "how many plays" differently for one listing.
 *
 * 🔴 NO SCREENSHOT COVER FALLBACK. A moderator has to see that the listing has no cover —
 * the same reason the author's own `listMine` read passes `null` here.
 */
export function listingQueueFacts(
  listing: ListingQueueFactsSource,
  /** The listing's civitai.red overrides, from the queue's one batched read for its page. */
  red?: ListingRedMediaImages | null
): ListingQueueFacts {
  return {
    playCount: cardOpenCount(listing),
    iconUrl: iconUrl(listing.icon),
    coverUrl: coverUrl(listing.cover, null),
    reviewMedia: listingReviewMedia(listing, red),
  };
}

/**
 * Project a hydrated listing row → the PUBLIC card DTO (allowlist).
 *
 * 🔴 `beta` is passed IN, and it is the SAME manual-apply trap `projectListingDetail`
 * documents at length — with a wider blast radius, because this projection backs the
 * public `/apps` GRID. Putting `isBeta: true` into `listingHydrateSelect` (the obvious
 * implementation, and the select this function's rows come from) makes every store read
 * that shares it throw P2022 from the moment this deploys until a human runs the SQL. The
 * caller resolves it through `readListingBetaManyForRender`, which degrades to an empty map on
 * ANY error, and the
 * row is not even consulted for it here. It defaults to {@link BETA_NOT_SET} so the many
 * existing fixtures and call sites that pass one argument keep working unchanged.
 *
 * `restrictedAudience` is passed IN for the same manual-apply reason AND because it is
 * VIEWER-SCOPED: the caller derives it with `restrictedAudienceForViewer`. It defaults to
 * `null`, so a caller that forgets it discloses nothing.
 *
 * 🔴 `media` decides which images reach the card, per image and per request — see
 * `listing-media-audience.ts`. It defaults to {@link SFW_PUBLIC_MEDIA}, the narrowest public
 * view, so a caller that forgets it shows LESS, never more.
 */
export function projectListingCard(
  row: HydratedListing,
  beta: ListingBetaRead = BETA_NOT_SET,
  restrictedAudience: RestrictedListingAudience | null = null,
  media: ListingMediaView = SFW_PUBLIC_MEDIA,
  /** The moderator-set Official flag, resolved by the caller through
   *  `app-listing-official.service` (a no-type column — never on `row`). Defaults to `false`. */
  isOfficial = false
): ListingCard {
  const recommend = recommendRollup(row.metric);
  const {
    iconUrl: cardIconUrl,
    coverUrl: cardCoverUrl,
    coverVideoUrl: cardCoverVideoUrl,
  } = projectListingMedia(row, media, { gallery: false });
  return {
    // Author-declared beta label — resolved by the caller through the manual-apply guard,
    // never selected on `row`. `false` covers BOTH "not in beta" and "the columns are not
    // there yet"; the card has no way to render the difference and no reason to.
    isBeta: beta.isBeta,
    isOfficial,
    id: row.id,
    slug: row.slug,
    kind: row.kind as ListingKind,
    name: row.name,
    tagline: row.tagline ?? null,
    category: row.category ?? null,
    contentRating: row.contentRating ?? null,
    iconUrl: cardIconUrl,
    coverUrl: cardCoverUrl,
    coverVideoUrl: cardCoverVideoUrl,
    creator: creatorChip(row.user),
    recommend,
    reviewCount: listingReviewCount(recommend),
    // Number for on-site, `null` for off-site — see `cardOpenCount`.
    openCount: cardOpenCount(row),
    // The card's "Updated …" line. Guarded like the detail rail's date row: the date is
    // decoration, so a row without one renders no date rather than failing the grid.
    updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : undefined,
    restrictedAudience,
    kindData: cardKindData(row),
  };
}

/**
 * The listing columns `detailKindData` actually reads. Widened from
 * `HydratedListing` (which still satisfies it structurally — this is a pure
 * relaxation, no behaviour change) so a caller holding only the four off-site
 * columns can reuse the REAL projection instead of re-deriving it.
 *
 * 🔴 That reuse is the point: `app-listing-actionable.service` runs the go-live
 * actionability gate through this exact function, so the gate and the store can
 * never disagree about what a listing's detail renders. The on-site inputs are
 * optional because the on-site arm is the only consumer of them.
 */
export type DetailKindDataSource = {
  kind: string;
  slug: string;
  // `| undefined` so a Prisma *create input* (whose nullable columns are optional)
  // satisfies this as-is. Both consumers below (`safeExternalUrl` and the
  // `|| null` on `connectClientId`) treat `undefined` identically to `null`.
  externalUrl?: string | null;
  connectClientId?: string | null;
  appBlockId?: string | null;
  appBlock?: { manifest: Prisma.JsonValue } | null;
};

export function detailKindData(row: DetailKindDataSource): ListingDetailKindData {
  if (row.kind === 'offsite') {
    return {
      kind: 'offsite',
      externalUrl: safeExternalUrl(row.externalUrl),
      // The OAuth client_id is public (it's sent in the connect URL); the secret
      // is never selected here. Null when no OAuth app is connected.
      //
      // 🔴 `|| null`, NOT `?? null`, and that is deliberate: this used to read
      // `subKind === 'connect' ? row.connectClientId ?? null : null`, and the
      // removed sub-kind was `connectClientId ? 'connect' : 'external-link'` —
      // a TRUTHINESS test. So an EMPTY-STRING client id projected as `null`
      // before, and `?? null` would newly project it as `''`. `|| null` keeps
      // the wire value byte-identical for every input.
      connectClientId: publicConnectClientId(row),
    };
  }
  return {
    kind: 'onsite',
    appBlockId: row.appBlockId ?? null,
    hasPage: manifestHasPage(row.appBlock?.manifest),
    // Already-public standalone origin (no token/scope) — same host the webhook
    // validates the bundle's iframe against. Shared derivation with the card
    // projection (onsiteLiveUrl) so list + detail can never drift.
    liveUrl: onsiteLiveUrl(row.slug),
  };
}

/**
 * MOD-ONLY review preview: project a SHADOW / pending listing (by its own id — the
 * review row's `appListingId`) into the SAME `ListingCard` + `ListingDetail` store
 * shapes the public `getAppDetail` read serves, so the moderator sees the app's
 * REAL media (icon / cover / ordered screenshots) + scalars (name / tagline /
 * description / category / contentRating / creator) laid out as the store card +
 * detail — before approval.
 *
 * Reuses `listingHydrateSelect` + `projectListingCard` / `projectListingDetail`
 * verbatim (the SAME image→CDN-URL derivation as the approved-listing read), so the
 * preview can never drift from the live store projection and there is NO second
 * image-URL builder. UNLIKE the public read it is NOT status-filtered (a mod may
 * preview a draft / pending / shadow listing); the caller (`moderatorProcedure`) is
 * the authz gate. Read-only — no listing mutation. Returns `null` when the id has no
 * listing row (the client then falls back to a placeholder-art layout preview).
 */
/** {@link ListingReviewMedia} plus the screenshots, in order — the moderator preview's media. */
export type ListingReviewPreviewMedia = ListingReviewMedia & {
  screenshots: (ListingReviewImage & { caption: string | null })[];
};

export async function getListingPreviewForReview(args: { listingId: string }): Promise<{
  card: ListingCard;
  detail: ListingDetail;
  media: ListingReviewPreviewMedia;
} | null> {
  const row = await dbRead.appListing.findUnique({
    where: { id: args.listingId },
    // `revisionOfId` on top of the shared select — the beta read below is keyed on the
    // PARENT for a shadow. Spread here rather than added to `listingHydrateSelect`, so the
    // public grid and detail reads are untouched (same pattern as `status` on the public
    // detail read). It is an ordinary long-standing column, not a manual-apply one.
    // `connectRequestedScopes` is spread in here rather than living in
    // `listingHydrateSelect`, so the public grid never depends on its manual-apply
    // migration — see the note at that select. Same reason `revisionOfId` is spread.
    select: {
      ...listingHydrateSelect,
      // The image ids too, for the review's per-image reveal (`media` below). Moderator-only.
      icon: { select: { ...listingMediaImageSelect, id: true } },
      cover: { select: { ...listingMediaImageSelect, id: true } },
      screenshots: {
        ...listingHydrateSelect.screenshots,
        select: { caption: true, image: { select: { ...listingMediaImageSelect, id: true } } },
      },
      revisionOfId: true,
      connectRequestedScopes: true,
      status: true,
    },
  });
  if (!row) return null;
  // Same manual-apply guard as the public read — a moderator previewing a shadow must
  // see the source link the apply will publish, and the preview must not 500 while the
  // migration is outstanding. `args.listingId` is the row this preview projects (a
  // shadow id here, deliberately), not its parent.
  //
  // 🔴 THE BETA READ IS KEYED ON THE **PARENT** FOR A SHADOW, and that is what lets beta
  // stay off the revision round trip entirely. Beta is never staged: every write targets the
  // live listing, so the PARENT row is the only place the current declaration exists. A
  // shadow's own beta columns are therefore not a source of truth — and the consequence of
  // reading them is worse than staleness, which is what an earlier version of this comment
  // said. NOTHING writes them: `beginListingRevision` clones no beta column and every write
  // path targets the parent, so a shadow's `is_beta` / `beta_message` hold the SCHEMA
  // DEFAULTS (`false` / `null`) for every shadow, always. Keying this read on the shadow id
  // would not show a moderator a stale value; it would remove the badge and the notice from
  // EVERY revision preview, which is precisely the framing the `preview` omission ledger in
  // `AppListingDetailBody` exists to guarantee.
  //
  // 🔴 THIS REPLACED A CLONE, AND REMOVING THAT CLONE IS THE POINT. `beginListingRevision`
  // used to copy the columns onto the shadow purely so this preview could render them. That
  // put an ordering constraint on `updateListing` — the parent's beta write had to land
  // before the shadow was minted or the clone captured the pre-edit value — and honouring it
  // hoisted a WRITE above the patch validation, so a patch that failed validation applied
  // its beta half anyway. Reading the parent here needs no clone, no ordering rule, and
  // cannot go stale.
  const betaSourceId = row.revisionOfId ?? args.listingId;
  // The visibility level is keyed on the PARENT for the same reason beta is: every level
  // write targets the live listing, so a shadow's own column is never the source of truth.
  // The civitai.red overrides are THIS row's (a shadow's own go live with it), read through the
  // WRITE client like the rest of the review's media state (`getListingAssets`), so the preview
  // shows what the approve will apply.
  // The Official flag is keyed on the PARENT too: the moderator write targets the live listing
  // only (`revision_of_id IS NULL`), so a shadow's own column is never the source of truth.
  const [sourceRepo, beta, levels, red, isOfficial, issueTracker] = await Promise.all([
    readListingSourceRepoUrl(args.listingId, dbRead),
    readListingBetaForRender(betaSourceId, dbRead),
    readListingVisibilityManyForRender([betaSourceId], dbRead),
    readListingRedMediaManyForRender(dbWrite, [args.listingId]),
    readListingOfficialForRender(betaSourceId, dbRead),
    // THIS row's link (the shadow's, for a revision): it is staged on the shadow and is exactly
    // what approving publishes, so the moderator must see it.
    readListingIssueTrackerUrlForRender(args.listingId, dbRead),
  ]);
  // The caller is `moderatorProcedure`, so the viewer IS a moderator — who may always know
  // the level. Stated through the shared rule rather than by passing the raw level through.
  const restrictedAudience = restrictedAudienceForViewer({
    visibility: levels.get(betaSourceId)?.visibility ?? null,
    status: row.status,
    floor: 'moderators',
    isOwner: false,
    isModerator: true,
  });
  return {
    // 🔴 MODERATOR_REVIEW_MEDIA: the reviewer sees what is attached — including media the
    // public gate would hide (still scanning, flagged, above the rating) — so it can be rejected.
    card: projectListingCard(row, beta, restrictedAudience, MODERATOR_REVIEW_MEDIA, isOfficial),
    detail: {
      ...projectListingDetail(
        row,
        [],
        sourceRepo.value,
        beta,
        row.connectRequestedScopes,
        restrictedAudience,
        MODERATOR_REVIEW_MEDIA,
        isOfficial
      ),
      issueTrackerUrl: issueTracker.value,
    },
    media: {
      ...listingReviewMedia(row, red.get(args.listingId)),
      screenshots: row.screenshots.flatMap((s) => {
        const image = s.image?.url
          ? reviewImage(s.image, (i) =>
              i.url ? listingMediaEdgeUrl(i.url, LISTING_SCREENSHOT_WIDTH) : null
            )
          : null;
        return image ? [{ ...image, caption: s.caption ?? null }] : [];
      }),
    },
  };
}

/**
 * Project a hydrated listing row → the PUBLIC detail DTO (allowlist).
 *
 * `collaborators` is passed IN rather than selected on `row`, and that is deliberate
 * on two counts:
 *   1. INERTNESS. `app_collaborators` is a MANUAL-APPLY table. A nested Prisma select
 *      on it would make the whole public store-detail read fail with P2021 until a
 *      human applies the migration — turning an additive feature into an outage. The
 *      caller resolves them through `safeCollaboratorQuery`, which degrades to `[]`.
 *   2. PURITY. This projection stays synchronous and IO-free, so it remains directly
 *      unit-testable (which is how the public-projection allowlist is pinned).
 *
 * 🔴 The chips are built by the SAME `creatorChip` allowlist as `creator` — exactly
 * `{id, username, image}`, nothing else, ever.
 * `app-collaborator.public-projection.test.ts` asserts the projected key set is exactly
 * those three even when the input user row carries extra fields (email, bannedAt, …), so
 * a wider `select` upstream cannot leak through this seam.
 *
 * 🔴 `sourceRepoUrl` is passed IN for EXACTLY reason (1) above, and it is worth being
 * explicit that this is the same trap a second time, not a copied habit.
 * `app_listings.source_repo_url` is a MANUAL-APPLY COLUMN. Putting `sourceRepoUrl: true`
 * into `listingHydrateSelect` — the obvious implementation — makes every public store
 * read that shares that select (the `/apps` GRID as well as this detail page) throw
 * P2022 from the moment this deploys until a human runs the SQL. The caller resolves it
 * through `readListingSourceRepoUrl`, which degrades to null, and the row is not even
 * consulted for it here. It defaults to `null` so the several test fixtures and the
 * moderator preview path that call this with two arguments keep working unchanged.
 */
export function projectListingDetail(
  row: HydratedListing,
  collaborators: Array<{ id: number; username: string | null; image: string | null }> = [],
  sourceRepoUrl: string | null = null,
  beta: ListingBetaRead = BETA_NOT_SET,
  /**
   * The raw `AppListing.connectRequestedScopes` bitmask, PASSED IN for the same reason
   * `sourceRepoUrl` and `beta` are: its column is manual-apply and is deliberately not
   * named in `listingHydrateSelect`, which the public `/apps` GRID shares. Each DETAIL
   * caller spreads it into its own select and hands it here.
   *
   * Defaulting to `null` means a caller that forgets it discloses NOTHING rather than
   * throwing — the safe direction for a permissions surface, and the same default shape
   * as its two neighbours.
   */
  connectRequestedScopes: number | null = null,
  /** Viewer-scoped — see `projectListingCard`. `null` by default: discloses nothing. */
  restrictedAudience: RestrictedListingAudience | null = null,
  /** Per-image media gate — see `projectListingCard`. Defaults to the narrowest public view. */
  media: ListingMediaView = SFW_PUBLIC_MEDIA,
  /** The moderator-set Official flag — see `projectListingCard`. Defaults to `false`. */
  isOfficial = false
): ListingDetail {
  const recommend = recommendRollup(row.metric);
  const gallery = projectListingMedia(row, media);
  return {
    restrictedAudience,
    // Author-declared beta label + note. Passed IN for the SAME manual-apply reason as
    // `sourceRepoUrl` above — the columns are never named in `listingHydrateSelect`.
    // 🔴 `beta.isBeta`, NOT `beta.betaMessage != null`: an author may declare beta WITHOUT
    // writing a note, and the badge must still show. Deriving the flag from the message
    // would make a note the price of the label.
    isBeta: beta.isBeta,
    // 🔴 Only carried when the flag is set. A stale note left behind by an author who
    // turned beta OFF must not reach a public DTO, and clearing it at the write site alone
    // would leave every row written before that rule existed able to leak one.
    betaMessage: publicBetaMessage(beta),
    isOfficial,
    collaborators: collaborators
      .map((u) => creatorChip(u))
      .filter((c): c is ListingCreatorChip => c !== null),
    id: row.id,
    serialId: row.serialId,
    slug: row.slug,
    kind: row.kind as ListingKind,
    name: row.name,
    tagline: row.tagline ?? null,
    description: row.description ?? null,
    category: row.category ?? null,
    contentRating: row.contentRating ?? null,
    iconUrl: gallery.iconUrl,
    coverUrl: gallery.coverUrl,
    coverVideoUrl: gallery.coverVideoUrl,
    creator: creatorChip(row.user),
    recommend,
    reviewCount: listingReviewCount(recommend),
    // ISO-8601, not a `Date` — this DTO also crosses the transformer-less public REST
    // boundary. See the field's docstring on `ListingDetail`.
    updatedAt: row.updatedAt.toISOString(),
    // `COALESCE(install_count, 0)` in projection form: a listing with no metric row
    // has had no installs, exactly as the ranking SQL reads it.
    installCount: row.metric?.installCount ?? 0,
    // The card's play count, from the same projection, so the page and the card agree.
    openCount: cardOpenCount(row),
    // Public source-repo link — resolved by the caller through the manual-apply guard,
    // never selected on `row`. See this function's docstring. Normalised at every write
    // (`validateRepositoryUrl`), so what reaches the wire is always
    // `https://<allowlisted-host>/<owner>/<repo>`.
    sourceRepoUrl: sourceRepoUrl ?? null,
    // Issue-tracker / support link. A no-type column (raw SQL only), so this projection carries
    // `null` and the callers that read it (`getListingDetail`, the moderator preview) override it.
    issueTrackerUrl: null,
    // The submitting GitHub Actions run (no-type columns, raw SQL only). `null` here;
    // `getListingDetail` overrides it for an on-site listing whose serving version has one from a
    // public repository. The moderator preview shows none.
    actionsRunSource: null,
    screenshots: gallery.screenshots,
    kindData: detailKindData(row),
    // Fork opt-in + provenance. Not on `row` (manual-apply, no-type columns — raw SQL only), so
    // this projection carries the "nothing to say" values and `getListingDetail` overrides them
    // from `app-fork.service`. Every other caller (the moderator review preview) shows no fork
    // facts, which is the safe default for both: no Fork action, no attribution.
    forkable: false,
    forkOf: null,
    // Pre-launch permission disclosure. IDENTICAL projection to the one
    // `BlockRegistry.getAppDetail` already ships for the same purpose — the
    // approved scope ids, string-filtered, `[]` when the column is NULL.
    //
    // 🔴 `approvedScopes`, NOT the manifest's self-declared `scopes`, AND THE REASON
    // IS THAT THE TWO GENUINELY DIVERGE — do not "simplify" this to `manifest.scopes`.
    //
    // ⚠ An earlier version of this comment claimed they "can never disagree because
    // the approve paths write them in the same update". That is FALSE, and it deleted
    // the only reason this line reads the column it does.
    // `src/pages/api/v1/developer/block-manifests.ts` updates `manifest` + `version`
    // on an existing AppBlock WITHOUT touching `approvedScopes`, and sets
    // `status: 'pending'` — deliberately, so a publisher cannot swap `iframe.src` or
    // sandbox tokens post-approval without re-entering moderation. So a row can hold
    // a v2 manifest declaring `['models:read:self','ai:write:budgeted']` alongside a
    // v1 `approvedScopes` of `['models:read:self']`.
    //
    // Reading the manifest there would publish a scope NOBODY APPROVED on a public
    // store page — the app's own claim about itself, rendered as if granted.
    // `approvedScopes` is written only by the three approve paths
    // (`publish-request.service.ts`), which take `manifest.scopes` verbatim at approve
    // time; there is no per-scope narrowing mechanism, so the only skew is
    // approve→deploy, where this over-discloses. That is the safe direction.
    //
    // 🔴 GATED ON `kind`, NEVER ON `appBlockId` NULLNESS — they are not the same
    // predicate. `mapAppBlockToListing` mints `kind: 'offsite'` WITH a non-null
    // `appBlockId` whenever the source AppBlock carries an `externalUrl`, reachable
    // through the mod proc `blocks.backfillAppListings`; `schema.full.prisma` says in
    // as many words to discriminate on `kind`.
    //
    // 🔴 THE CONSOLIDATION VEHICLE ALREADY EXISTS — `CAPABILITIES_BY_KIND` /
    // `listingKindSupports` in `src/shared/constants/app-capabilities.constants.ts`.
    // If this gate is ever consolidated, ADD A CAPABILITY CELL there; do NOT build a
    // new helper.
    //
    // 🔴 DELIBERATELY NO COUNTS AND NO SITE LIST HERE — read
    // `KIND_CAPABILITY_LEDGER` in
    // `src/server/services/blocks/__tests__/app-access.call-site-ledger.test.ts`,
    // which is growth-and-shrink gated and therefore cannot go stale the way a
    // sentence can. THREE successive drafts of this comment quoted a number or a
    // site list and all three were WRONG: "the third consumer" (undercount), then
    // "five, open-coded by hand" (two already used the table), then "~14 absorbed"
    // (that figure belongs to `app-access.service.ts`'s separate OWNERSHIP-gate
    // consolidation, not to the capability table) alongside "two of five already
    // route through it" (it is four of five). Each wrong draft was written while
    // fixing the previous one. The form is the defect, not the arithmetic — so the
    // number now lives only where a test asserts it.
    //
    // Without the gate, such a row renders the off-site disclosure — "This app runs
    // entirely off-platform — no Civitai install, account access, or permissions" —
    // directly above "This app can… ai:write:budgeted". Two contradictory SECURITY
    // claims on a public store page. The population is 0 in production (measured
    // 2026-08-11: offsite 5 rows, 0 with a block), so this is PREVENTION, not a
    // live bug — and prevention is cheap here because it is one clause.
    scopes: listingDetailScopes(row),
    // The OFF-SITE analog of `scopes` above: the account permissions an
    // OAuth-connect listing will ASK the viewer to approve, decoded from the
    // `connectRequestedScopes` bitmask into TokenScope enum-keys.
    //
    // 🔴 GATED ON `kind` **AND ON THE CONNECT CLIENT'S PRESENCE**, and the second
    // half is not belt-and-braces — omitting it is a live public-page defect.
    //
    // `connectClient` is `onDelete: SetNull` (`schema.full.prisma:2899`) while
    // `connectRequestedScopes` is an independent `Int?` the cascade never touches, and
    // deleting an OAuth client is owner-callable with no check for referencing
    // listings. `app-transfer.constants.ts` already records the resulting state in
    // writing — "SetNull nulls the listing's connectClientId, STRANDING the
    // connectRequestedScopes … an owner-initiated route out of this refusal EXISTS
    // TODAY". The listing stays `approved` and keeps serving.
    //
    // Without this clause that stranded row publishes scopes while
    // `shouldShowOffsiteDisclosure` — which is `… && !kindData.connectClientId` — turns
    // TRUE, so one public page renders "no Civitai install, account access, or
    // permissions" directly above "Permissions this app may request (2) / Sensitive
    // permissions (2)". Two contradictory SECURITY claims, and the permissions half is
    // the FALSE one: with no client, nothing can be asked for. `app-listing.service.test.ts`
    // already refuses exactly this shape for `scopes`, in those words.
    //
    // ⚠ THIS IS NOT THE `appBlockId`-vs-`kind` RULE, AND AN EARLIER DRAFT CONFLATED
    // THEM. That rule says do not infer an on-site KIND from `appBlockId` nullness —
    // `mapAppBlockToListing` can mint `kind: 'offsite'` WITH a non-null `appBlockId`, so
    // `kind` is the kind discriminator and stays one here. `connectClientId` is not
    // being used as a kind discriminator: it answers a different question — is there a
    // client that could request anything at all — and `kind === 'offsite'` does not
    // imply there is one.
    //
    // 🔴 DECODED HERE, SERVER-SIDE, THROUGH THE SHARED TABLE. `tokenScopeMaskToList`
    // is the same expansion the hub's OAuth consent screen uses; its own module
    // says forking the bitmask/labels would be a latent security bug. Sending the
    // raw Int instead would push that decode onto every consumer of a PUBLIC REST
    // endpoint and couple them to bit positions.
    //
    // 🔴 NO STATUS CLAUSE, DELIBERATELY. `getListingDetail` already returns null
    // for `status !== 'approved'` before reaching this projection, so a draft's
    // intended scopes cannot ride the public read; adding the clause here would be
    // unreachable on that path. On the OTHER caller it would be actively wrong —
    // `getListingPreviewForReview` is deliberately not status-filtered so a
    // moderator can preview a draft, and a status gate here would blank the
    // enumeration they are reviewing. `appListingConnectScopes.test.ts` pins both
    // halves so this reliance cannot rot into a sentence nobody rechecks.
    // Truthiness on `connectClientId`, not `!= null` — `kindData` normalises `'' → null`
    // (`row.connectClientId || null` above), so an empty string must read as "no client"
    // on BOTH sides or the two surfaces disagree at exactly that value.
    connectScopes: listingDetailConnectScopes(row, connectRequestedScopes),
  };
}

/**
 * The detail's beta note: carried only while the flag is set (see `betaMessage` in
 * {@link projectListingDetail}). Shared with the registry adapter's listing stream.
 */
export function publicBetaMessage(beta: Pick<ListingBetaRead, 'isBeta' | 'betaMessage'>) {
  return beta.isBeta ? beta.betaMessage : null;
}

/**
 * The off-site detail's `kindData.connectClientId`: the public OAuth client id, or null for an
 * on-site listing and an off-site one with none (an empty id reads as none; see `detailKindData`).
 * Shared with the registry adapter's listing stream.
 */
export function publicConnectClientId(row: {
  kind: string;
  connectClientId?: string | null;
}): string | null {
  return row.kind === 'offsite' ? row.connectClientId || null : null;
}

/**
 * The detail's `forkable`: the author's opt-in, only for an on-site app, whose source is hosted
 * here. Shared with the registry adapter's listing stream.
 */
export function publicForkable(kind: string, forkable: boolean): boolean {
  return kind === 'onsite' && forkable;
}

/**
 * The detail's `scopes`: an on-site listing's approved scope ids, `[]` otherwise (see `scopes` in
 * {@link projectListingDetail}). Shared with the registry adapter's listing stream.
 */
export function listingDetailScopes(row: {
  kind: string;
  appBlock: { approvedScopes: unknown } | null;
}): string[] {
  const approved = row.appBlock?.approvedScopes;
  return row.kind === 'onsite' && Array.isArray(approved)
    ? approved.filter((s): s is string => typeof s === 'string')
    : [];
}

/**
 * The detail's `connectScopes`: an off-site listing's requested scope keys, only while it has a
 * connect client, `[]` otherwise (see `connectScopes` in {@link projectListingDetail}). Shared with
 * the registry adapter's listing stream.
 */
export function listingDetailConnectScopes(
  row: { kind: string; connectClientId: string | null },
  connectRequestedScopes: number | null
): string[] {
  return row.kind === 'offsite' &&
    Boolean(row.connectClientId) &&
    typeof connectRequestedScopes === 'number'
    ? tokenScopeMaskToList(BigInt(connectRequestedScopes)).map((s) => s.key)
    : [];
}

// ---------------------------------------------------------------------------
// SQL fragment builders (exported for the SQL drift-guard unit tests).
// ---------------------------------------------------------------------------

/**
 * The `top-rated` Bayesian recommend sort key, as a single zero-padded sortable
 * TEXT. Reused IDENTICALLY in SELECT (AS sort_key) + the keyset WHERE — if it
 * drifts, keyset pagination silently skips rows.
 *
 *   score = (C*m + up) / (C + up + down)
 *     C = prior (LISTING_BAYES_PRIOR), m = global recommend mean, up/down =
 *     thumbsUp/Down from the AppListingMetric rollup (0 when absent).
 *   0-review apps → score = m (mid-pack). Ties break on the `popular` key (plays, or
 *   installs for an off-site app, then installs — {@link listingPopularSortKey}), then
 *   on id. Most apps have no reviews yet, so without the plays tie-break nearly the whole
 *   store tied and fell through to id.
 */
export function listingBayesianSortKey(globalMean: number): Prisma.Sql {
  const score = Prisma.sql`(
    (${LISTING_BAYES_PRIOR}::float * ${globalMean}::float + COALESCE(m.thumbs_up_count, 0))
    / (${LISTING_BAYES_PRIOR}::float + COALESCE(m.thumbs_up_count, 0) + COALESCE(m.thumbs_down_count, 0))
  )`;
  // NB: lpad length args cast to ::int — Prisma binds JS number constants as
  // bigint, and `lpad(text, bigint, unknown)` has no overload (signature is
  // `lpad(text, integer, text)`) → the query 500s at runtime otherwise. (Same
  // trap the AppBlock rating sort hit; see block-registry.service.)
  return Prisma.sql`(
    lpad(round(${score} * ${BAYES_SCORE_SCALE})::bigint::text, ${BAYES_SCORE_PAD}::int, '0')
    || ${listingPopularSortKey()}
  )`;
}

/**
 * The `popular` sort key, as one zero-padded sortable TEXT:
 *
 *   lpad(usage, 20) || lpad(installs, 20)    (then `al.id`, from the keyset tuple)
 *   usage = plays (`open_count`) for an ON-SITE listing, installs for any other kind
 *
 * Plays, because plays are what the store card shows.
 *
 * 🔴 AN OFF-SITE LISTING HAS NO PLAY COUNT, NOT ZERO PLAYS — its `open_count` column is
 * the `NOT NULL DEFAULT 0`, and `cardOpenCount` projects it as `null`. Ranking it on that
 * 0 would pin every off-site app below every played on-site app, so its usage falls back
 * to installs instead. The kind test is the same positive `= 'onsite'` `cardOpenCount`
 * uses, so the sort and the card agree on which listings have a play count.
 *
 * Reused IDENTICALLY in SELECT (AS sort_key) + the keyset WHERE (so the cursor pages on
 * this exact key), as the `top-rated` tie-break, and for sub-listings through their parent
 * (`al` is the parent there). Fixed width, well inside `LISTING_CURSOR_MAX`.
 */
export function listingPopularSortKey(): Prisma.Sql {
  return Prisma.sql`(
    lpad((CASE WHEN al.kind = 'onsite' THEN COALESCE(m.open_count, 0)
               ELSE COALESCE(m.install_count, 0) END)::text, ${COUNT_PAD}::int, '0')
    || lpad(COALESCE(m.install_count, 0)::text, ${COUNT_PAD}::int, '0')
  )`;
}

/** The sort-key TEXT expression for a given sort (+ whether it sorts DESC). */
export function listingSortKeyExpr(
  sort: ListingSort,
  globalMean: number
): { expr: Prisma.Sql; descending: boolean } {
  switch (sort) {
    case 'top-rated':
      return { expr: listingBayesianSortKey(globalMean), descending: true };
    case 'popular':
      return { expr: listingPopularSortKey(), descending: true };
    case 'newest':
      return {
        expr: Prisma.sql`to_char(al.created_at AT TIME ZONE 'UTC', 'YYYYMMDDHH24MISSUS')`,
        descending: true,
      };
    case 'name':
    default:
      // `name` is unbounded `text`; the RAW sort key is encoded into the base64 cursor, so a
      // long name could overflow the cursor bound (`LISTING_CURSOR_MAX`, sized for 64
      // four-byte characters) and halt pagination (BAD_REQUEST). Bound the key to 64 chars —
      // IDENTICAL in SELECT + the keyset WHERE (same `expr`), so paging stays exact; `al.id`
      // remains the total-order tiebreak, so a 64-char-truncation collision still paginates.
      return { expr: Prisma.sql`left(LOWER(al.name), 64)`, descending: false };
  }
}

/**
 * Maturity gate — hide each mature rating (r/x/xxx) this request may not see: all of them off a
 * red-capable host, and on one whichever the viewer's browsing level leaves out
 * (`matureRatingsAllowed`). The SQL twin of `matureRatingAllowed`: a rating is hidden exactly when
 * that predicate refuses it. Mirrors the AppBlock `matureHostSqlFilter`. Fail-closed: a
 * null/unknown rating is treated as SFW (kept); the direction is fail-closed for the MATURE
 * rows we must hide. G / PG / PG-13 are never filtered here.
 */
export function listingMatureFilter(allowed: MatureRatingsAllowed): Prisma.Sql {
  return matureFilterFor(Prisma.sql`al.content_rating`, allowed);
}

/** {@link listingMatureFilter} for the sub-listing alias `s`: the same rule, item cards included. */
export function subListingMatureFilter(allowed: MatureRatingsAllowed): Prisma.Sql {
  return matureFilterFor(Prisma.sql`s.content_rating`, allowed);
}

/** The mature ratings, each hidden unless `MatureRatingsAllowed` admits it. */
const MATURE_RATINGS = ['r', 'x', 'xxx'] as const;

function matureFilterFor(column: Prisma.Sql, allowed: MatureRatingsAllowed): Prisma.Sql {
  const hidden = MATURE_RATINGS.filter((rating) => !allowed[rating]);
  if (hidden.length === 0) return Prisma.sql`TRUE`;
  // Literals from the fixed list above, never input, so the statement text names the ratings.
  const list = Prisma.raw(hidden.map((rating) => `'${rating}'`).join(', '));
  if (hidden.length === 1) return Prisma.sql`COALESCE(LOWER(${column}), '') <> ${list}`;
  return Prisma.sql`COALESCE(LOWER(${column}), '') NOT IN (${list})`;
}

/**
 * The account behind a store row is still active: not banned, not deleted. The one owner rule
 * for every store arm — the listing owner (`al.user_id`, inside {@link storeEligibilityWhere})
 * and a sub-listing's author (`s.author_user_id`) — so a banned or deleted account's apps and
 * items leave the store together. An `EXISTS`, not a join, so it can sit in any WHERE.
 */
export function storeOwnerEligibleWhere(userIdColumn: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`EXISTS (
        SELECT 1 FROM "User" store_owner
        WHERE store_owner.id = ${userIdColumn}
          AND store_owner."bannedAt" IS NULL AND store_owner."deletedAt" IS NULL
      )`;
}

/**
 * Every condition that makes a LISTING eligible for the store grid, over the aliases `al`
 * (the listing) and `ab` (its backing block). The parent arm and the sub-listing arm of the
 * catalog statement both apply this to the parent row, so a child can never be visible while
 * its parent is not. Do not copy any of it into either arm.
 *
 * `userId` narrows it to one developer's listings (the "More by this developer" rail, the
 * profile Apps tab and the developer track record). It only ever adds a term, and when it is
 * absent the statement is byte-identical to the grid's, so existing cache entries keep their keys.
 */
export function storeEligibilityWhere(args: {
  levelFilter: Prisma.Sql;
  kind: ListingKind | null;
  category: string | null;
  /** Which mature ratings this request may see — `matureRatingsAllowed(redCapable, level)`. */
  mature: MatureRatingsAllowed;
  scope: StoreVisibilityScope;
  userId?: number | null;
}): Prisma.Sql {
  const ownerTerm =
    args.userId != null ? Prisma.sql`\n      AND al.user_id = ${args.userId}` : Prisma.empty;
  return Prisma.sql`${args.levelFilter}
      -- A shadow revision is status='draft' and the level gate can admit a draft, so this is
      -- what keeps a shadow's un-reviewed content out of the store.
      AND al.revision_of_id IS NULL
      -- A banned or deleted owner's listings leave the store with them.
      AND ${storeOwnerEligibleWhere(Prisma.sql`al.user_id`)}
      -- An onsite listing appears only once its block has deployed successfully at least once.
      AND (al.kind <> 'onsite' OR ab.current_version_deployed_at IS NOT NULL)
      AND (${args.kind}::text IS NULL OR al.kind = ${args.kind}::text)
      AND (${args.category}::text IS NULL OR al.category = ${args.category}::text)
      AND ${listingMatureFilter(args.mature)}
      AND ${listingPublicVisibilityFilter(args.scope)}${ownerTerm}`;
}

/**
 * The sort key for a sub-listing. The rating and popularity sorts reuse the PARENT's key, so
 * a child ties with its parent and the `tb` column orders the parent first.
 */
export function subListingSortKeyExpr(sort: ListingSort, globalMean: number): Prisma.Sql {
  switch (sort) {
    case 'top-rated':
    case 'popular':
      return listingSortKeyExpr(sort, globalMean).expr;
    case 'newest':
      return Prisma.sql`to_char(COALESCE(s.approved_at, s.created_at) AT TIME ZONE 'UTC', 'YYYYMMDDHH24MISSUS')`;
    case 'name':
    default:
      return Prisma.sql`left(LOWER(s.title), 64)`;
  }
}

/**
 * The STORE-SCOPE kind predicate — the load-bearing security boundary for the
 * public external App-store GA. Mirrors `listingMatureFilter`'s pure-`Prisma.Sql`
 * shape (uses the `al` alias, safe to AND into the keyset WHERE):
 *   - `full`            → `TRUE` (no kind restriction — byte-identical to today).
 *   - `public-external` → `al.kind = 'offsite'` — the offsite subset ONLY, whether
 *     or not the listing links an OAuth client. Onsite App Blocks are excluded.
 *     🔴 The kind gate is `kind='offsite'`, NOT `connect_client_id IS NULL` — an
 *     offsite listing is public whether or not it links an OAuth connect client.
 *     (This used to say "for BOTH sub-kinds (`connect` AND `external-link`)";
 *     that display taxonomy is gone — offsite is one kind — but the gate itself
 *     is unchanged, because it never keyed on the sub-kind in the first place.)
 *   - `none`            → `FALSE` — fail-closed. (The router short-circuits `none`
 *     before reaching SQL, so this is defense-in-depth, never the live path.)
 *
 * Exported so the drift-guard unit test can assert the exact SQL each scope emits.
 */
export function listingPublicVisibilityFilter(scope: StoreVisibilityScope): Prisma.Sql {
  if (scope === 'full') return Prisma.sql`TRUE`;
  if (scope === 'public-external') return Prisma.sql`al.kind = 'offsite'`;
  return Prisma.sql`FALSE`;
}

/**
 * The per-listing LEVEL gate — the status predicate this read has always had, WIDENED by
 * the viewer's audience floor.
 *
 * It replaces the bare `al.status = 'approved'` rather than being ANDed beside it, because
 * the whole point is that the level decides. Three properties, each load-bearing:
 *
 * 🔴 AN UNSET LEVEL (NULL) FALLS BACK TO THE PRE-FEATURE PREDICATE. The first disjunct IS
 * the old `al.status = 'approved'`, scoped to rows nobody has set a level on. That is what
 * makes this inert on every existing row and on every row a future approval mints — eight
 * scattered writes set `status='approved'` across four services with no chokepoint, and
 * none of them has to learn about this column.
 *
 * 🔴 A LEVEL THAT IS SET IS AUTHORITATIVE, INCLUDING ON AN `approved` LISTING. The second
 * disjunct admits only rows whose level the viewer's floor sees, so an owner can RESTRICT a
 * live listing as well as widen a draft. A stored value this build does not recognise is in
 * NO floor's level list, so it is excluded — fail closed.
 *
 * 🔴 THE WHOLE THING IS BOUNDED BY A STATUS ALLOWLIST, NOT BY THE LEVEL ALONE. `removed`
 * and `rejected` are negative moderation outcomes, and a level that reached them would be a
 * partial un-takedown of the owner's own app — so they are excluded here as well as at the
 * mutation, because a row can carry a level set BEFORE it was taken down.
 *
 * ⚠️ IT ALWAYS NAMES `al.visibility`, AND THE MANUAL-APPLY CASE IS HANDLED AT THE CALLER.
 * This is raw SQL inside a cached statement, so a missing column is a PARSE error no
 * per-column guard can swallow — `listAvailableListings` catches it and re-runs the
 * pre-feature predicate. An earlier revision pre-flight PROBED for the column here, which
 * cost a round trip on every grid read INCLUDING cache hits; neither in-tree sibling does
 * that, and both degrade via a catch instead.
 *
 * Exported so the drift-guard unit test can assert the exact SQL each floor emits.
 */
export function listingLevelVisibilityFilter(floor: ListingAudienceFloor): Prisma.Sql {
  // 🔴 PER-STATUS LEVEL LISTS, BECAUSE THE REVIEW CEILING IS PER STATUS. One shared
  // `al.visibility IN (...)` across every eligible status was a moderator-review bypass: it
  // admitted a `draft` carrying `visibility='public'` to the anonymous store, with a name,
  // URL and content rating no moderator had seen. See `maxVisibilityForStatus`.
  //
  // An unreviewed status against a non-moderator cohort admits NOTHING, so its list is
  // EMPTY — and an empty `IN ()` is a syntax error, hence the explicit FALSE.
  const approvedLevels = visibilitiesVisibleToForStatus(floor, 'approved');
  const unreviewed = VISIBILITY_ELIGIBLE_LISTING_STATUSES.filter((st) => st !== 'approved');
  const unreviewedLevels = visibilitiesVisibleToForStatus(floor, 'draft');
  // 🔴 AN ARM THE CEILING ADMITS NOTHING THROUGH IS OMITTED, NOT EMITTED AS `FALSE`. Two
  // reasons, and the second is why it matters beyond tidiness: an empty `IN ()` is a syntax
  // error, and a bare `FALSE` in this statement trips a sibling drift-guard
  // (`app-listing.public-scope.test.ts`) that scans the emitted SQL for exactly that word to
  // prove the KIND gate has not failed closed. Leaving one here would have made an unrelated
  // guard red for a reason that has nothing to do with what it protects.
  const arms: Prisma.Sql[] = [];
  if (approvedLevels.length) {
    arms.push(
      Prisma.sql`(al.status = 'approved' AND al.visibility IN (${Prisma.join(approvedLevels)}))`
    );
  }
  if (unreviewedLevels.length) {
    arms.push(
      Prisma.sql`(al.status IN (${Prisma.join(unreviewed)}) AND al.visibility IN (${Prisma.join(
        unreviewedLevels
      )}))`
    );
  }
  // No arm at all ⇒ a set level admits this cohort nowhere, so only the unset-and-approved
  // baseline remains.
  if (!arms.length) return Prisma.sql`(al.visibility IS NULL AND al.status = 'approved')`;
  return Prisma.sql`(
        (al.visibility IS NULL AND al.status = 'approved')
        OR (al.visibility IS NOT NULL AND (${Prisma.join(arms, ' OR ')}))
      )`;
}

// ---------------------------------------------------------------------------
// Global recommend mean (the Bayesian prior mean `m`, 1h-cached scalar).
// ---------------------------------------------------------------------------

/**
 * The store-wide mean recommend rate `m` across listings that have reviews
 * (up/(up+down) from the metric rollup), cached 1h. Falls back to the neutral
 * 0.5 when the store has no reviews yet (dark/empty) so a 0-review world still
 * produces a sane, stable `top-rated` sort.
 */
export async function getGlobalRecommendMean(): Promise<number> {
  const cacheable = queryCache(dbRead, 'getGlobalListingRecommendMean', 'v1');
  const rows = await cacheable<{ mean: number | null }[]>(
    Prisma.sql`
      SELECT AVG(m.thumbs_up_count::float / (m.thumbs_up_count + m.thumbs_down_count)) AS mean
      FROM app_listing_metrics m
      JOIN app_listings al ON al.id = m.app_listing_id
      WHERE al.status = 'approved'
        AND (m.thumbs_up_count + m.thumbs_down_count) > 0
    `,
    { ttl: CacheTTL.hour, tag: [APP_LISTING_RECOMMEND_MEAN_TAG] }
  );
  return rows[0]?.mean ?? DEFAULT_RECOMMEND_MEAN;
}

// ---------------------------------------------------------------------------
// The unified store CATALOG cache (`listAvailableListings`) + its ONE buster.
// ---------------------------------------------------------------------------

/**
 * Build the read-through cache for the `/apps` store's keyset id page, for ONE
 * viewer class.
 *
 * 🔴 THE TWO SECURITY-BOUNDARY AXES ARE LITERAL KEY SEGMENTS, NOT HASH INPUT.
 *
 * `queryCache` builds its redis key as `[key, version, queryCacheKeyHash(query)]
 * .join(':')` (`~/server/utils/cache-helpers`), a SHA-256 of the statement. The caller
 * supplies hashed bytes: `decodeListingCursor` slices `cursorSortKey` and `cursorId`
 * out of a lenient base64url decode as free strings (only `cursorMean` is
 * range-validated), and both land in this statement as bound params. A boundary that
 * lived only inside the hash would rest on that hash never colliding.
 *
 * So the two axes that are SECURITY BOUNDARIES are lifted out of the hashed
 * payload and into the `key` string itself:
 *
 *   · `scope` — `listingPublicVisibilityFilter`. `full` is the whole approved
 *     catalog; `public-external` is offsite-only. That is the public/onsite
 *     boundary (civitai#3983). A cross-scope entry would serve on-site apps
 *     into the anonymous `GET /api/v1/apps` response.
 *   · `redCapable` — `listingMatureFilter`. A cross-capability entry serves
 *     `r`/`x` listings onto a SFW host.
 *
 * With both in the literal prefix, the class boundary does not depend on the hash.
 * `__tests__/app-listing.catalog-cache.test.ts` pins that the boundary lives in
 * the un-hashed segments.
 *
 * The remaining axes (`kind`, `category`, `sort`, `cursor`, `limit`) stay in the hash:
 * `cursor` is a free-form string of up to `LISTING_CURSOR_MAX` characters, so a literal
 * segment for it would make the redis keyspace AND the `cache_name` metric label
 * request-controlled and unbounded.
 *
 * Why `queryCache` + a bust tag, and not the alternatives:
 *
 * · **NOT `fetchThroughCache`** — it takes no `tag` option, so `bustCacheTag`
 *   cannot drive it and a moderator's approve/delist would not be visible until
 *   the TTL expired.
 *
 * · **NOT `clearCacheByPattern`** — banned for bust-on-mutation; see that
 *   function's own header. A prior use ran a cluster SCAN over a ~60M-key shard,
 *   producing redis timeouts and 504 waves, and was reverted.
 *
 * · **NOT a generation counter** — a counter folded into the key leaves the old
 *   entries in redis to expire on their own, so a bust multiplies the keyspace
 *   instead of reclaiming it. The tag set holds the exact keys to delete.
 *
 * ⚠️ `key` is also the `cache_name` label on the hit/miss counters. Its cardinality
 * is bounded at 90 (3 scopes × 3 audience floors × (1 SFW + 4 red mature states) × 2
 * sub-listing states) — every component is a closed enum, never a request-controlled string.
 *
 * 🔴 THE MATURE STATE (whether R and X are allowed — `matureRatingsAllowed`) IS A LITERAL KEY
 * SEGMENT TOO: it decides which ROWS come back, so a page built for a viewer with R enabled must
 * never be served to a PG-only one. It is the two booleans, never the raw browsing level, so
 * viewers whose levels differ only in PG / PG-13 / XXX / Blocked share one entry.
 *
 * The sub-listing segment is literal for the same reason: it changes which ROWS the statement
 * returns, so a flag-on page must never be served to a flag-off viewer.
 *
 * 🔴 THE AUDIENCE FLOOR IS A LITERAL KEY SEGMENT FOR THE SAME REASON `scope` IS, and it
 * had to be: it changes which ROWS the cached statement returns. Folding it into the
 * statement hash would put a security-boundary axis behind a hash of caller-chosen bytes,
 * and leaving it out entirely would serve one cohort's id page to another — a moderator's
 * page, including `draft` listings, to a general viewer. It is a closed 3-value enum.
 */
function catalogPageCache(
  scope: StoreVisibilityScope,
  floor: ListingAudienceFloor,
  redCapable: boolean,
  withSubListings: boolean,
  mature: MatureRatingsAllowed
) {
  return queryCache(
    dbRead,
    `listAvailableAppListings:${scope}:${floor}:${redCapable ? 'red' : 'sfw'}:${
      withSubListings ? 'sl' : 'nosl'
    }:m${mature.r ? 'r' : '-'}${mature.x ? 'x' : '-'}${mature.xxx ? 'X' : '-'}`,
    'v1'
  );
}

let subListingTableMissingLogged = false;

/** Logged once per process: the manual-apply sub-listing tables are absent. */
function noteSubListingTableMissing(err: unknown): void {
  if (subListingTableMissingLogged) return;
  subListingTableMissingLogged = true;
  logToAxiom({
    name: 'app-sub-listing-table-missing',
    type: 'warning',
    message: err instanceof Error ? err.message : String(err),
  });
}

/**
 * Bust the `/apps` store catalog cache. THE one buster — nothing else deletes the tag.
 *
 * 🔴 THE RULE IS "BUST WHEN A CACHED AXIS OR CATALOG MEMBERSHIP MOVES", NOT "every
 * listing-state mutation busts". Several call sites used to invoke the latter as a
 * "uniform rule"; it is not uniform, and stating it that way made a reader's model of
 * the cache wrong in the expensive direction — it implies that a writer WITHOUT a bust
 * is a bug, when a whole enumerated list of them are deliberate and correct. The cached
 * statement reads
 * `al.status`, `al.kind`, `al.revision_of_id`, `al.category`, `al.content_rating`,
 * `al.user_id` (developer-filtered pages only — an ownership move, e.g. `claimListing`,
 * shifts which developer's rail and record a listing counts toward),
 * `al.app_block_id` + `ab.current_version_deployed_at` (the deploy gate and its join
 * key) and the `sort_key` inputs (`al.name`, `al.created_at`, the metric rollup) — and
 * nothing else. Every other column on the card is hydrated live below the cache and can
 * never be served stale. ⚠️ The metric rollup is on `app_listing_metrics`, not on this
 * table, and its two writers deliberately do NOT bust; `APP_LISTING_CATALOG_TAG`'s
 * header in `app-listing-cache.constants.ts` states that exception in full.
 *
 * Some busts ARE kept on paths that are inert today, as cheap defence-in-depth against
 * a future edit promoting the row into the catalog: `updateListing`'s `removed` and
 * `draft`/`pending` branches, its material-shadow branch, `submitListingRevision`,
 * `rejectExternalRequest` and `claimListing`. Each says so at its own call site. They
 * are a judgement, not the rule.
 *
 * ⚠️ THAT LIST IS PROSE AND NOTHING ASSERTS ON IT. The ledger pins WHICH functions bust
 * and which are `EXEMPT`; it does not pin which of the busts are inert, because that is
 * a claim about the SQL a branch can write rather than about a call site. Re-derive it
 * from the call-site comments rather than trusting the enumeration here.
 *
 * The asserted form of the rule — every `AppListing` writer either busts or is on an
 * `EXEMPT` list with a reason — is
 * `~/server/services/blocks/__tests__/app-listing.catalog-bust-ledger.test.ts`. That
 * file, not this paragraph, is what a new mutation has to satisfy.
 *
 * Fire-and-forget by the caller's convention (mirrors `bustRecommendMeanCache` in
 * `app-listing-review.service`): a cache-bus outage must never fail the mutation
 * that already committed. The worst case of a swallowed failure is a stale store
 * grid for at most `CacheTTL.sm`; the worst case of a thrown one is a moderator
 * action that reports failure after having succeeded.
 */
export async function bustAppListingCatalogCache(): Promise<void> {
  await bustCacheTag([APP_LISTING_CATALOG_TAG]);
}

// ---------------------------------------------------------------------------
// Read procs (over BOTH kinds, approved-only, public allowlist).
// ---------------------------------------------------------------------------

/**
 * Who is looking, as far as the viewer-scoped `restrictedAudience` field needs to know.
 *
 * Defaults to {@link ANONYMOUS_LISTING_VIEWER} wherever it is optional: an omitted viewer is
 * told nothing a cohort-admitted stranger would not be, which is the fail-closed direction.
 */
export type ListingViewer = { userId: number | null; isModerator: boolean };

const ANONYMOUS_LISTING_VIEWER: ListingViewer = Object.freeze({
  userId: null,
  isModerator: false,
});

/**
 * The one place a store read turns a listing's level into its viewer-scoped
 * `restrictedAudience`. Ownership is the listing's `userId` — the creator chip's id — and
 * never a client-supplied value.
 */
function restrictedAudienceForRow(
  row: { status: string; user: { id: number } | null },
  visibility: AppListingVisibility | null,
  floor: ListingAudienceFloor,
  viewer: ListingViewer
): RestrictedListingAudience | null {
  return restrictedAudienceForViewer({
    visibility,
    status: row.status,
    floor,
    isOwner: viewer.userId !== null && row.user !== null && row.user.id === viewer.userId,
    isModerator: viewer.isModerator,
  });
}

export type ListAvailableListingsOpts = {
  /** The viewer, for `restrictedAudience` only — never for which ROWS are returned. */
  viewer?: ListingViewer;
  redCapable?: boolean;
  scope?: StoreVisibilityScope;
  /**
   * The viewer's audience floor. 🔴 DEFAULTS TO `public`, THE LEAST-PRIVILEGED VALUE —
   * the floor is the NARROWEST level that admits the viewer, so the widest level is the
   * weakest grant. An omitted floor therefore admits only what an anonymous viewer could
   * already see, which is the same fail-closed posture `narrowStoreScope` applies to
   * `scope` and for the same reason: a default is an authorization decision.
   */
  floor?: ListingAudienceFloor;
  /**
   * Mix approved sub-listings into the page (the `app-store-sub-listings` flag). Off by
   * default, and the public REST catalog never sets it, so its output is unchanged.
   */
  includeSubListings?: boolean;
  /**
   * The viewer's browsing level: whether r/x listings are on the page (on a red-capable host,
   * each needs its own bit; missing reads as PG, so neither) and the per-render check of
   * sub-listing images.
   */
  viewerBrowsingLevel?: number | null;
};

/**
 * List approved listings of BOTH kinds for the unified store. Keyset-paginated
 * over a computed `sort_key`; the row-value tuple `(sort_key, id)` is a total
 * keyset so a paged scan stays stable even across tied sort values.
 *
 * Two-step: a raw keyset query resolves the ORDERED, filtered page of ids
 * (joining the metric rollup for the sort), then a live hydration fetches the public
 * projection fields and we re-apply the raw order.
 *
 * With `includeSubListings`, the keyset runs over the UNION of listings and their approved
 * sub-listings, ordered `(sort_key, tb, id)` where `tb` is 0 for a listing and 1 for a child,
 * so a parent sorts before its children on an equal key.
 */
export async function listAvailableListings(
  input: ListAppListingsInput,
  opts?: ListAvailableListingsOpts & { includeSubListings?: false }
): Promise<{ items: ListingCard[]; nextCursor?: string }>;
export async function listAvailableListings(
  input: ListAppListingsInput,
  opts: ListAvailableListingsOpts
): Promise<{ items: StoreGridItem[]; nextCursor?: string }>;
export async function listAvailableListings(
  input: ListAppListingsInput,
  opts: ListAvailableListingsOpts = {}
): Promise<{ items: StoreGridItem[]; nextCursor?: string }> {
  const { kind, category, sort, cursor, limit, userId } = input;
  const redCapable = opts.redCapable ?? false;
  const floor: ListingAudienceFloor = opts.floor ?? 'public';
  // 🔴 FAIL CLOSED on an absent / unrecognized scope (civitai#3983). This used to be
  // `opts.scope ?? 'full'`, on the reasoning that every caller passes an explicit
  // scope. Every caller does — and production still reached here with `undefined`,
  // so the `??` fired and this function served the WHOLE approved catalog (on-site
  // apps included) to anonymous callers of the public REST endpoint. A default is an
  // authorization decision; the only safe one here is `none` → `FALSE` predicate →
  // an empty page. `narrowStoreScope` is the single shared rule; see
  // `~/shared/utils/store-visibility-scope`.
  const scope = narrowStoreScope(opts.scope);
  const includeSubListings = opts.includeSubListings === true;
  // Computed once, so the SQL predicate and the literal cache-key segment read the same value.
  const mature = matureRatingsAllowed(redCapable, opts.viewerBrowsingLevel);

  const { cursorSortKey, cursorId, cursorMean } = decodeListingCursor(cursor);

  // Only `top-rated` needs the global mean. PIN it into the cursor across a
  // paging session (page 1 reads the 1h cache + encodes it; pages 2..N reuse
  // the pinned value, NOT a fresh read) so the sort key can't shift mid-scan.
  // ⚠️ THERE IS NO PRE-FLIGHT PROBE HERE. The degradation for the manual-apply
  // `visibility` column is the `isMissingColumnError` catch on the cached read below and
  // nothing else; deleting that catch takes the public grid down while the migration is
  // outstanding.
  const globalMean = sort === 'top-rated' ? cursorMean ?? (await getGlobalRecommendMean()) : 0;

  const { expr: sortKeyExpr, descending } = listingSortKeyExpr(sort, globalMean);
  const dir = descending ? Prisma.sql`DESC` : Prisma.sql`ASC`;
  const keysetCmp = descending ? Prisma.sql`<` : Prisma.sql`>`;
  const eligibility = (levelFilter: Prisma.Sql) =>
    storeEligibilityWhere({
      levelFilter,
      kind: kind === 'all' ? null : kind,
      category: category ?? null,
      mature,
      scope,
      // A bound parameter, so it is in the statement hash, not the literal key: a per-user key
      // segment would make the `cache_name` metric label unbounded.
      userId: userId ?? null,
    });

  // 1 = the cursor sits on a child row: children sort after their parent on the same key.
  const cursorTb = isAppSubListingId(cursorId) ? 1 : 0;
  // On the parents-only statement a child cursor means every parent on that sort key was
  // already served (parents sort before their children), so it resumes strictly after the
  // key. Comparing the parent id against an `asl_` id instead would serve such a parent
  // twice, e.g. when the flag turns off or the tables are missing between two pages.
  const parentKeyset =
    cursorTb === 1
      ? Prisma.sql`${sortKeyExpr} ${keysetCmp} ${cursorSortKey}::text`
      : Prisma.sql`(${sortKeyExpr}, al.id) ${keysetCmp} (${cursorSortKey}::text, ${cursorId}::text)`;

  // 🔴 CACHED. Only the keyset ID PAGE is cached — the hydration below stays a live
  // read, exactly as `getPostsInfinite` (`~/server/services/post.service`) does it, so
  // a card's mutable projection fields are never served from two different ages.
  //
  // The cache is built PER VIEWER CLASS: `scope`, `floor`, `redCapable`, the sub-listing
  // state and the mature state (`mature`) are literal segments of the redis key,
  // deliberately outside the statement hash. See
  // {@link catalogPageCache}.
  //
  // TTL = `CacheTTL.sm` (180s). Moderator and owner actions on a listing call
  // `bustAppListingCatalogCache()`. Banning or deleting the owner (or a sub-listing's
  // author) also removes rows, through `storeOwnerEligibleWhere`, and those paths bust
  // nothing: they are bounded by the TTL alone.
  //
  // 🔴 WHAT THE TTL IS AND IS NOT. It is a bound on staleness for the paths that have
  // no mutation to hang a bust on. It is NOT a redis-outage backstop: `queryCache` has no
  // fail-open, so a redis outage is a 500 on `/apps` and on `GET /api/v1/apps`.
  const parentsOnlyPage = (levelFilter: Prisma.Sql) =>
    catalogPageCache(
      scope,
      floor,
      redCapable,
      false,
      mature
    )<{ id: string; sort_key: string }[]>(
      Prisma.sql`
    SELECT al.id, ${sortKeyExpr} AS sort_key
    FROM app_listings al
    LEFT JOIN app_listing_metrics m ON m.app_listing_id = al.id
    LEFT JOIN app_blocks ab ON ab.id = al.app_block_id
    WHERE ${eligibility(levelFilter)}
      AND (
        ${cursorSortKey}::text IS NULL
        OR ${parentKeyset}
      )
    ORDER BY sort_key ${dir}, al.id ${dir}
    LIMIT ${limit + 1}
  `,
      { ttl: CacheTTL.sm, tag: [APP_LISTING_CATALOG_TAG] }
    );

  // The keyset over (sort_key, tb, id), for one arm whose tb is fixed. Applied inside each arm
  // with its own ORDER BY / LIMIT so neither arm sorts more than a page.
  const armKeyset = (keyExpr: Prisma.Sql, idCol: Prisma.Sql, tb: number) => Prisma.sql`(
        ${cursorSortKey}::text IS NULL
        OR ${keyExpr} ${keysetCmp} ${cursorSortKey}::text
        OR (${keyExpr} = ${cursorSortKey}::text AND (
          ${tb}::int > ${cursorTb}::int
          OR (${tb}::int = ${cursorTb}::int AND ${idCol} ${keysetCmp} ${cursorId}::text)
        ))
      )`;
  const childKeyExpr = subListingSortKeyExpr(sort, globalMean);
  const withSubListingsPage = (levelFilter: Prisma.Sql) =>
    catalogPageCache(
      scope,
      floor,
      redCapable,
      true,
      mature
    )<{ id: string; sort_key: string }[]>(
      Prisma.sql`
    SELECT u.id, u.sort_key FROM (
      (SELECT al.id, ${sortKeyExpr} AS sort_key, 0 AS tb
      FROM app_listings al
      LEFT JOIN app_listing_metrics m ON m.app_listing_id = al.id
      LEFT JOIN app_blocks ab ON ab.id = al.app_block_id
      WHERE ${eligibility(levelFilter)}
        AND ${armKeyset(sortKeyExpr, Prisma.sql`al.id`, 0)}
      ORDER BY sort_key ${dir}, al.id ${dir}
      LIMIT ${limit + 1})
      UNION ALL
      (SELECT s.id, ${childKeyExpr} AS sort_key, 1 AS tb
      FROM app_sub_listings s
      JOIN app_listings al ON al.id = s.parent_listing_id
      JOIN app_sub_listing_parents sp ON sp.parent_listing_id = s.parent_listing_id
      LEFT JOIN app_listing_metrics m ON m.app_listing_id = al.id
      LEFT JOIN app_blocks ab ON ab.id = al.app_block_id
      WHERE ${eligibility(levelFilter)}
        AND ${subListingStoreArmWhere(storeOwnerEligibleWhere(Prisma.sql`s.author_user_id`))}
        AND ${subListingMatureFilter(mature)}
        AND ${armKeyset(childKeyExpr, Prisma.sql`s.id`, 1)}
      ORDER BY sort_key ${dir}, s.id ${dir}
      LIMIT ${limit + 1})
    ) u
    ORDER BY u.sort_key ${dir}, u.tb ASC, u.id ${dir}
    LIMIT ${limit + 1}
  `,
      { ttl: CacheTTL.sm, tag: [APP_LISTING_CATALOG_TAG] }
    );

  // 🔴 THE VISIBILITY CATCH IS NARROW AND THE FALLBACK IS THE PRE-FEATURE PREDICATE. Not
  // `private`, which would empty the public grid on an unapplied migration, and not `public`,
  // which would admit drafts. Everything that is not a missing column PROPAGATES, because
  // degrading on those turns a real outage into a quietly short store page.
  const pageWithVisibilityFallback = (withSubListings: boolean) => {
    const page = withSubListings ? withSubListingsPage : parentsOnlyPage;
    return page(listingLevelVisibilityFilter(floor)).catch((err: unknown) => {
      if (!isMissingColumnError(err)) throw err;
      noteDegradedRead(VISIBILITY_READ_DEGRADED_EVENT, err);
      return page(Prisma.sql`al.status = 'approved'`);
    });
  };

  // The sub-listing tables are manual-apply too: while they are absent the store serves
  // parents only rather than failing.
  const idRows = await pageWithVisibilityFallback(includeSubListings).catch(
    async (err: unknown) => {
      if (!includeSubListings) throw err;
      const { isMissingTableError } = await import('~/server/services/blocks/missing-table-error');
      if (!isMissingTableError(err)) throw err;
      noteSubListingTableMissing(err);
      return pageWithVisibilityFallback(false);
    }
  );

  const trimmed = idRows.slice(0, limit);
  const last = trimmed[trimmed.length - 1];
  const pinnedMean = sort === 'top-rated' ? globalMean : undefined;
  const nextCursor =
    idRows.length > limit && last
      ? encodeListingCursor(last.sort_key, last.id, pinnedMean)
      : undefined;

  if (trimmed.length === 0) return { items: [], nextCursor: undefined };

  const pageIds = trimmed.map((r: { id: string; sort_key: string }) => r.id);
  const items = await hydrateStoreGridItems(pageIds, {
    redCapable,
    floor,
    viewer: opts.viewer ?? ANONYMOUS_LISTING_VIEWER,
    viewerBrowsingLevel: opts.viewerBrowsingLevel,
  });
  return { items, nextCursor };
}

/**
 * The store cards of `pageIds` (listing and sub-listing ids), in that order: the live
 * hydration below the cached id page. An id with no hydrated row is dropped.
 */
async function hydrateStoreGridItems(
  pageIds: string[],
  opts: {
    redCapable: boolean;
    floor: ListingAudienceFloor;
    viewer: ListingViewer;
    viewerBrowsingLevel?: number | null;
  }
): Promise<StoreGridItem[]> {
  const { redCapable, floor, viewer } = opts;
  const listingIds = pageIds.filter((id) => !isAppSubListingId(id));
  const subListingIds = pageIds.filter((id) => isAppSubListingId(id));
  // 🔴 IN PARALLEL, not serially: all four reads are keyed on ids already in hand. The beta
  // and level reads are render-tolerant (a failure renders every card as not-beta / unbadged).
  //
  // 🔴 THE LEVEL IS READ LIVE HERE, NOT TAKEN FROM THE CACHED ID PAGE, and it is RE-CHECKED
  // against this viewer (`restrictedAudienceForRow`) rather than assumed from the row having
  // been admitted. An id page cached before its owner narrowed a listing can still carry
  // that row for up to the TTL if a bust was missed; re-deriving means the stale card shows
  // no badge instead of telling an excluded viewer how it is now restricted. A missing
  // column — or any other read fault — degrades to an empty map ⇒ every card `null`; a
  // cosmetic badge never fails the grid.
  // `status` is spread in for that check only; it is never projected.
  //
  // SKIPPED for an anonymous `public`-floor viewer: no owner, no moderator, and the `public`
  // floor admits no restricted level, so `restrictedAudienceForViewer` can only answer `null`
  // and the read could never reach the response (the anonymous `/apps` grid and every public
  // REST page). A signed-in viewer on the same floor still needs it — they may OWN a row.
  // Per-image media gate for every card on this page — see `listing-media-audience.ts`. Built
  // from the same `redCapable` that keys the id cache above, and applied BELOW it, to the live
  // hydration: the cache never holds media, so it cannot serve one host's media to the other.
  const media: ListingMediaView = {
    kind: 'public',
    audience: { redCapable, viewerBrowsingLevel: opts.viewerBrowsingLevel },
  };
  const levelCanDisclose = viewer.userId !== null || viewer.isModerator || floor !== 'public';
  const listingBatch = Promise.all([
    listingIds.length
      ? dbRead.appListing.findMany({
          where: { id: { in: listingIds } },
          select: { ...listingHydrateSelect, status: true },
        })
      : Promise.resolve([] as Array<HydratedListing & { status: string }>),
    listingIds.length
      ? readListingBetaManyForRender(listingIds, dbRead)
      : Promise.resolve(new Map<string, ListingBetaRead>()),
    hydrateSubListingCards(dbRead, subListingIds, {
      browsingLevel: opts.viewerBrowsingLevel,
      redCapable,
    }),
    levelCanDisclose
      ? readListingVisibilityManyForRender(listingIds, dbRead)
      : Promise.resolve(new Map<string, { visibility: AppListingVisibility | null }>()),
    // 🔴 The civitai.red icon / cover overrides are read ONLY for a red-capable request: a
    // non-red page never touches them (and the projection would ignore them anyway).
    redCapable && listingIds.length
      ? readListingRedMediaManyForRender(dbRead, listingIds)
      : Promise.resolve(new Map<string, ListingRedMediaImages>()),
  ]);
  // The Official badge (no-type column; degrades to "none" on any error) — concurrent with the
  // batch above, issued after it.
  const officialIdsRead = readListingOfficialManyForRender(listingIds, dbRead);
  const [hydrated, betaById, subListingById, visibilityById, redById] = await listingBatch;
  const officialIds = await officialIdsRead;
  const byId = new Map(hydrated.map((r) => [r.id, r] as const));
  const items: StoreGridItem[] = [];
  for (const id of pageIds) {
    const child = subListingById.get(id);
    if (child) {
      items.push(child);
      continue;
    }
    const row = byId.get(id);
    // 🔴 `?? BETA_NOT_SET`, not `?? BETA_UNAVAILABLE`: a row present in `hydrated` but
    // absent from the beta map means the columns WERE readable and that listing simply had
    // no row when the second query ran.
    if (row) {
      items.push(
        projectListingCard(
          row,
          betaById.get(row.id) ?? BETA_NOT_SET,
          restrictedAudienceForRow(
            row,
            visibilityById.get(row.id)?.visibility ?? null,
            floor,
            viewer
          ),
          { ...media, red: redById.get(row.id) ?? null },
          officialIds.has(row.id)
        )
      );
    }
  }

  return items;
}

/**
 * The store cards of the listings `slugs` names, in that order, for a search answered elsewhere
 * (the app index): only listings this viewer could find in the store grid with the same `kind`
 * and `category`, through the same eligibility predicate and the same live hydration as
 * {@link listAvailableListings}. A slug the viewer could not find there is dropped. Listings
 * only: sub-listing cards are never returned. Not cached: the id read is keyed on the slugs.
 */
export async function listStoreListingsBySlugs(
  slugs: string[],
  input: Pick<ListAppListingsInput, 'kind' | 'category'>,
  opts: ListAvailableListingsOpts = {}
): Promise<ListingCard[]> {
  if (slugs.length === 0) return [];
  const redCapable = opts.redCapable ?? false;
  const floor: ListingAudienceFloor = opts.floor ?? 'public';
  const scope = narrowStoreScope(opts.scope);
  const mature = matureRatingsAllowed(redCapable, opts.viewerBrowsingLevel);
  const idsFor = (levelFilter: Prisma.Sql) =>
    dbRead.$queryRaw<{ id: string; slug: string }[]>(Prisma.sql`
    SELECT al.id, al.slug
    FROM app_listings al
    LEFT JOIN app_blocks ab ON ab.id = al.app_block_id
    WHERE ${storeEligibilityWhere({
      levelFilter,
      kind: input.kind === 'all' ? null : input.kind,
      category: input.category ?? null,
      mature,
      scope,
    })}
      AND al.slug = ANY(${slugs}::text[])
  `);
  // The same narrow degradation as the grid: a missing `visibility` column re-runs the
  // pre-feature predicate; anything else propagates.
  const rows = await idsFor(listingLevelVisibilityFilter(floor)).catch((err: unknown) => {
    if (!isMissingColumnError(err)) throw err;
    noteDegradedRead(VISIBILITY_READ_DEGRADED_EVENT, err);
    return idsFor(Prisma.sql`al.status = 'approved'`);
  });
  const items = await hydrateStoreGridItems(idsInSlugOrder(slugs, rows), {
    redCapable,
    floor,
    viewer: opts.viewer ?? ANONYMOUS_LISTING_VIEWER,
    viewerBrowsingLevel: opts.viewerBrowsingLevel,
  });
  return items.filter((item): item is ListingCard => !isAppSubListingId(item.id));
}

/**
 * The sub-listing cards of `ids`, in that order and each once: only those this viewer could find in
 * the store grid with sub-listings on and the same filters. `userId` names the PARENT's owner, as
 * the grid's child arm reads it. An id not found is dropped. Not cached. With the sub-listing tables
 * absent (manual-apply migration), none.
 */
export async function listStoreSubListingsByIds(
  ids: string[],
  input: Pick<ListAppListingsInput, 'kind' | 'category' | 'userId'>,
  opts: ListAvailableListingsOpts = {}
): Promise<SubListingCard[]> {
  const wanted = ids.filter((id) => isAppSubListingId(id));
  if (wanted.length === 0) return [];
  const redCapable = opts.redCapable ?? false;
  const floor: ListingAudienceFloor = opts.floor ?? 'public';
  const scope = narrowStoreScope(opts.scope);
  const mature = matureRatingsAllowed(redCapable, opts.viewerBrowsingLevel);
  const idsFor = (levelFilter: Prisma.Sql) =>
    dbRead.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT s.id
    FROM app_sub_listings s
    JOIN app_listings al ON al.id = s.parent_listing_id
    JOIN app_sub_listing_parents sp ON sp.parent_listing_id = s.parent_listing_id
    LEFT JOIN app_blocks ab ON ab.id = al.app_block_id
    WHERE ${storeEligibilityWhere({
      levelFilter,
      kind: input.kind === 'all' ? null : input.kind,
      category: input.category ?? null,
      mature,
      scope,
      userId: input.userId ?? null,
    })}
      AND ${subListingStoreArmWhere(storeOwnerEligibleWhere(Prisma.sql`s.author_user_id`))}
      AND ${subListingMatureFilter(mature)}
      AND s.id = ANY(${wanted}::text[])
  `);
  const read = () =>
    idsFor(listingLevelVisibilityFilter(floor)).catch((err: unknown) => {
      if (!isMissingColumnError(err)) throw err;
      noteDegradedRead(VISIBILITY_READ_DEGRADED_EVENT, err);
      return idsFor(Prisma.sql`al.status = 'approved'`);
    });
  const rows = await read().catch(async (err: unknown) => {
    const { isMissingTableError } = await import('~/server/services/blocks/missing-table-error');
    if (!isMissingTableError(err)) throw err;
    return [] as { id: string }[];
  });
  const found = new Set(rows.map((r) => r.id));
  const items = await hydrateStoreGridItems(
    [...new Set(wanted)].filter((id) => found.has(id)),
    {
      redCapable,
      floor,
      viewer: opts.viewer ?? ANONYMOUS_LISTING_VIEWER,
      viewerBrowsingLevel: opts.viewerBrowsingLevel,
    }
  );
  return items.filter((item): item is SubListingCard => isAppSubListingId(item.id));
}

/**
 * Per-listing public detail, by EXACTLY ONE of slug or id. Approved-only: a
 * missing OR non-approved (draft/pending/rejected) listing returns null — the
 * router maps that to NOT_FOUND so an unapproved listing can't be enumerated.
 * Off a red-capable host a mature (r/x) listing also returns null (→ NOT_FOUND).
 */
export async function getListingDetail(
  input: GetAppListingDetailInput,
  opts: {
    redCapable?: boolean;
    scope?: StoreVisibilityScope;
    /** The viewer's audience floor. Defaults to `public` — see `listAvailableListings`
     *  for why the widest level is the least-privileged default. */
    floor?: ListingAudienceFloor;
    /** The viewer, for `restrictedAudience` only. Defaults to anonymous. */
    viewer?: ListingViewer;
    /**
     * The viewer's browsing level: an r/x listing outside it is not served (missing reads as PG),
     * and the per-image media gate on a red-capable host.
     */
    viewerBrowsingLevel?: number | null;
  } = {}
): Promise<ListingDetail | null> {
  const redCapable = opts.redCapable ?? false;
  const floor: ListingAudienceFloor = opts.floor ?? 'public';
  const browsingLevel = opts.viewerBrowsingLevel;
  const gated = await loadStoreVisibleListingRow(input, {
    redCapable,
    scope: opts.scope,
    floor,
    browsingLevel,
  });
  if (!gated) return null;
  const { row, visibility } = gated;
  const runBlockId = actionsRunSourceBlockId(row);

  // All three extras run in PARALLEL with each other, so the public detail read still costs
  // ONE round trip more than the bare hydrate, not three. Each is separately guarded
  // against its own manual-apply migration being outstanding — the collaborator TABLE
  // (`safeCollaboratorQuery` → `[]`), the source-repo COLUMN (`readListingSourceRepoUrl` →
  // `{available:false, value:null}`) and the beta COLUMNS (`readListingBetaForRender` →
  // `BETA_UNAVAILABLE` on ANY error, because a cosmetic label must not 500 a public page).
  // The civitai.red overrides are a fourth, read ONLY for a red-capable request (and degrading
  // to "none" on any error, like beta).
  const [
    collaborators,
    sourceRepo,
    beta,
    red,
    forkProvenance,
    isOfficial,
    issueTracker,
    actionsRunSource,
  ] = await Promise.all([
    loadDisplayedCollaboratorChips(row.id),
    readListingSourceRepoUrl(row.id, dbRead),
    readListingBetaForRender(row.id, dbRead),
    redCapable
      ? readListingRedMediaManyForRender(dbRead, [row.id])
      : Promise.resolve(new Map<string, ListingRedMediaImages>()),
    // Fork opt-in + provenance (manual-apply columns; degrades to "not a fork" on any error).
    readListingForkProvenanceForRender(row.id, dbRead),
    // The Official badge (no-type column; degrades to "not official" on any error).
    readListingOfficialForRender(row.id, dbRead),
    // The Support link (no-type column; degrades to "no link" on any error).
    readListingIssueTrackerUrlForRender(row.id, dbRead),
    // The GitHub Actions run that submitted the serving version, public repositories only
    // (no-type columns; degrades to none on any error). On-site apps with a block only
    // (`actionsRunSourceBlockId`).
    runBlockId ? readLiveActionsRunSourceForListing(dbRead, runBlockId) : Promise.resolve(null),
  ]);
  // "Forked from …". The parent is resolved through THE SAME gate this read applies to its own
  // row, with this viewer's scope / floor / host — so a parent this viewer could not open in the
  // store yields `{ visible: false }`, indistinguishable from a deleted one, and its name never
  // reaches the DTO. One extra round trip, and only for a fork.
  const forkOf = await resolveForkAttribution(forkProvenance, (parentId) =>
    getStoreVisibleListingSummary(
      { id: parentId },
      { redCapable, scope: opts.scope, floor, viewerBrowsingLevel: browsingLevel }
    )
  );
  const detail = projectListingDetail(
    row,
    collaborators,
    sourceRepo.value,
    beta,
    row.connectRequestedScopes,
    // The level gate already admitted this viewer, and `restrictedAudienceForViewer`
    // re-applies that same predicate rather than relying on it — so if this gate is ever
    // widened (say, to let an owner open their own restricted listing), who is TOLD the level
    // still stays the owner, moderators and the cohort the level admits.
    restrictedAudienceForRow(row, visibility, floor, opts.viewer ?? ANONYMOUS_LISTING_VIEWER),
    {
      kind: 'public',
      audience: { redCapable, viewerBrowsingLevel: opts.viewerBrowsingLevel },
      red: red.get(row.id) ?? null,
    },
    isOfficial
  );
  return withDetailReads(detail, {
    issueTrackerUrl: issueTracker.value,
    actionsRunSource,
    forkable: forkProvenance.forkable,
    forkOf,
  });
}

/**
 * The public detail: {@link projectListingDetail}'s projection with the reads it leaves to its
 * caller (no-type columns, raw SQL only) applied, as `getListingDetail` serves it. The submitting
 * run is an on-site fact, and the fork opt-in only means something for an app whose source is hosted
 * here, so an off-site listing carries neither whatever its columns say.
 */
export function withDetailReads(
  detail: ListingDetail,
  reads: {
    issueTrackerUrl: string | null;
    actionsRunSource: ListingActionsRunSource | null;
    forkable: boolean;
    forkOf: ListingForkOf | null;
  }
): ListingDetail {
  return {
    ...detail,
    issueTrackerUrl: reads.issueTrackerUrl,
    actionsRunSource: detail.kind === 'onsite' ? reads.actionsRunSource : null,
    forkable: publicForkable(detail.kind, reads.forkable),
    forkOf: reads.forkOf,
  };
}

/**
 * One listing as a store CARD, by slug or id, through the same visibility gate as
 * `getListingDetail` (`loadStoreVisibleListingRow`): a listing the store would 404 returns
 * null here too.
 */
export async function getListingCard(
  input: GetAppListingDetailInput,
  opts: {
    redCapable?: boolean;
    scope?: StoreVisibilityScope;
    floor?: ListingAudienceFloor;
    viewer?: ListingViewer;
    viewerBrowsingLevel?: number | null;
  } = {}
): Promise<ListingCard | null> {
  const redCapable = opts.redCapable ?? false;
  const floor: ListingAudienceFloor = opts.floor ?? 'public';
  const gated = await loadStoreVisibleListingRow(input, {
    redCapable,
    scope: opts.scope,
    floor,
    browsingLevel: opts.viewerBrowsingLevel,
  });
  if (!gated) return null;
  const { row, visibility } = gated;
  const [beta, red, isOfficial] = await Promise.all([
    readListingBetaForRender(row.id, dbRead),
    redCapable
      ? readListingRedMediaManyForRender(dbRead, [row.id])
      : Promise.resolve(new Map<string, ListingRedMediaImages>()),
    readListingOfficialForRender(row.id, dbRead),
  ]);
  return projectListingCard(
    row,
    beta,
    restrictedAudienceForRow(row, visibility, floor, opts.viewer ?? ANONYMOUS_LISTING_VIEWER),
    {
      kind: 'public',
      audience: { redCapable, viewerBrowsingLevel: opts.viewerBrowsingLevel },
      red: red.get(row.id) ?? null,
    },
    isOfficial
  );
}

/**
 * The `{ id, slug, name }` of one listing IF this request may open its public store page, else
 * `null` — exactly the gates of {@link getListingDetail} (one shared loader), so "visible" can
 * never mean something different here. For the fork surfaces: resolving a fork's parent for the
 * "Forked from …" line, and refusing to list the forks of a listing the viewer cannot see.
 */
export async function getStoreVisibleListingSummary(
  input: GetAppListingDetailInput,
  opts: {
    redCapable: boolean;
    scope?: StoreVisibilityScope;
    floor?: ListingAudienceFloor;
    /**
     * The viewer's browsing level, for r/x listings. REQUIRED (nullable; `null`/`undefined` read
     * as PG) so no caller gets a silent "host gate only" default. Every caller is a public
     * surface — the detail page's "Forked from …" line, the fork list's parent check, starting a
     * fork — and passes the viewer's own level.
     */
    viewerBrowsingLevel: number | null | undefined;
  }
): Promise<{ id: string; slug: string; name: string } | null> {
  const gated = await loadStoreVisibleListingRow(input, {
    redCapable: opts.redCapable,
    scope: opts.scope,
    floor: opts.floor ?? 'public',
    browsingLevel: opts.viewerBrowsingLevel,
  });
  if (!gated) return null;
  return { id: gated.row.id, slug: gated.row.slug, name: gated.row.name };
}

/**
 * The off-site destination of one listing, for the `/apps/go/<listingId>` visit redirect — through
 * the SAME visibility gate as `getListingDetail` (`loadStoreVisibleListingRow`), so a listing this
 * viewer's detail page would 404 yields null here too, indistinguishable from a missing id.
 *
 * Null also for an ON-SITE listing and for an off-site one whose stored URL is not https. The URL
 * returned is the listing's STORED `externalUrl` (re-guarded by `safeExternalUrl`, the same check
 * the card and detail DTOs apply) — there is no parameter through which a caller could supply a
 * destination, which is what keeps the redirect from being an open redirect.
 */
export async function getStoreVisibleOffsiteDestination(
  listingId: string,
  opts: {
    redCapable: boolean;
    scope?: StoreVisibilityScope;
    floor?: ListingAudienceFloor;
    /** Required (nullable) like `getStoreVisibleListingSummary`: missing reads as PG. */
    viewerBrowsingLevel: number | null | undefined;
  }
): Promise<{ id: string; url: string } | null> {
  const gated = await loadStoreVisibleListingRow(
    { id: listingId },
    {
      redCapable: opts.redCapable,
      scope: opts.scope,
      floor: opts.floor ?? 'public',
      browsingLevel: opts.viewerBrowsingLevel,
    }
  );
  if (!gated || gated.row.kind !== 'offsite') return null;
  const url = safeExternalUrl(gated.row.externalUrl);
  return url ? { id: gated.row.id, url } : null;
}

/**
 * One listing resolved for the viewer's "My apps" home: its store card plus the raw inputs of
 * {@link storeVisibleListingRowGate}. The gate is deliberately NOT applied here — the pure
 * `buildMyApps` applies it, so the exclusion of delisted / unpublished / hidden listings is
 * unit-testable against the real predicate.
 */
export type StoreListingCandidate = {
  card: ListingCard;
  appBlockId: string | null;
  connectClientId: string | null;
  gate: {
    row: { status: string; kind: string; contentRating: string | null; revisionOfId: null };
    visibility: AppListingVisibility | null;
    deployedAt: Date | null;
  };
};

/**
 * Batch-load the TOP-LEVEL listings backing a set of App Blocks (on-site) and OAuth clients
 * (off-site), for the viewer's "My apps" home.
 *
 * Bounded by the caller: both id lists come from per-user reads that carry their own `take`.
 * `app_block_id` is UNIQUE (indexed); `connect_client_id` has no index of its own, so the
 * off-site half is a filter over `app_listings` — the same lookup the post "Published with"
 * chip already makes per page view (`postAppChipQuery`'s `connectListings`).
 *
 * The level is read with the PROPAGATING reader, because it feeds an admission decision: a
 * missing column yields an empty map (every level unset → the pre-feature rule), exactly as
 * the single-row detail path degrades; any other fault throws.
 */
export async function getStoreListingCandidates(
  links: { appBlockIds: readonly string[]; connectClientIds: readonly string[] },
  opts: { redCapable: boolean; viewerBrowsingLevel?: number | null }
): Promise<StoreListingCandidate[]> {
  const or: Prisma.AppListingWhereInput[] = [];
  if (links.appBlockIds.length) or.push({ appBlockId: { in: [...links.appBlockIds] } });
  if (links.connectClientIds.length) {
    or.push({ connectClientId: { in: [...links.connectClientIds] }, kind: 'offsite' });
  }
  if (!or.length) return [];

  const rows = await dbRead.appListing.findMany({
    where: { revisionOfId: null, OR: or },
    select: { ...listingHydrateSelect, status: true },
  });
  if (!rows.length) return [];

  const ids = rows.map((r) => r.id);
  const [levels, red] = await Promise.all([
    readListingVisibilityMany(ids, dbRead),
    opts.redCapable
      ? readListingRedMediaManyForRender(dbRead, ids)
      : Promise.resolve(new Map<string, ListingRedMediaImages>()),
  ]);

  return rows.map((row) => ({
    // No beta label and no restricted-audience badge: a launcher tile renders neither.
    card: projectListingCard(row, BETA_NOT_SET, null, {
      kind: 'public',
      audience: { redCapable: opts.redCapable, viewerBrowsingLevel: opts.viewerBrowsingLevel },
      red: red.get(row.id) ?? null,
    }),
    appBlockId: row.appBlockId ?? null,
    connectClientId: row.connectClientId ?? null,
    gate: {
      row: {
        status: row.status,
        kind: row.kind,
        contentRating: row.contentRating ?? null,
        revisionOfId: null,
      },
      visibility: levels.get(row.id)?.visibility ?? null,
      deployedAt: row.appBlock?.currentVersionDeployedAt ?? null,
    },
  }));
}

/**
 * The image a listing's public page offers link unfurlers (`og:image`) on this host, or null —
 * `listingSocialImage` over the same row, under EXACTLY the gates of {@link getListingDetail}
 * (one shared loader), so a listing whose detail this request may not read yields no image
 * either. Never the requester's browsing level, and never a civitai.red override (they are not
 * read here at all): see `listingSocialImage`.
 */
export async function getListingSocialImage(
  input: GetAppListingDetailInput,
  opts: {
    redCapable: boolean;
    scope?: StoreVisibilityScope;
    floor?: ListingAudienceFloor;
    /** The requester's browsing level, for the detail gate only. Missing reads as PG. */
    viewerBrowsingLevel?: number | null;
  }
): Promise<ListingSocialImage | null> {
  const gated = await loadStoreVisibleListingRow(input, {
    redCapable: opts.redCapable,
    scope: opts.scope,
    floor: opts.floor ?? 'public',
    browsingLevel: opts.viewerBrowsingLevel,
  });
  if (!gated) return null;
  return listingSocialImage(gated.row, { redCapable: opts.redCapable });
}

/**
 * Why the app detail page has nothing to show this viewer — when the reason is ONLY that the app
 * is rated R/X and their browsing level leaves that rating out. Returns just `{ contentRating }`
 * then, so the page can render a hidden state that explains it (instead of a 404); the app's
 * name, description and media never leave {@link getListingDetail}, which still returns null.
 *
 * Null for everything else: a listing the viewer may see, a missing one, or one hidden for any
 * other reason (the site gate off a mature-capable host, status, level, scope, deploy). So it
 * says no more than "an R/X app is here", and only to a request the site would otherwise serve
 * it to. Owners and moderators are not exempt; they can change their own level.
 */
export async function getListingHiddenByBrowsingLevel(
  input: GetAppListingDetailInput,
  opts: {
    redCapable: boolean;
    scope?: StoreVisibilityScope;
    floor?: ListingAudienceFloor;
    viewerBrowsingLevel: number | null | undefined;
  }
): Promise<{ contentRating: HiddenMatureRating } | null> {
  // Every gate EXCEPT the browsing level (all levels allowed), so a row that comes back is one
  // the level alone is hiding.
  const gated = await loadStoreVisibleListingRow(input, {
    redCapable: opts.redCapable,
    scope: opts.scope,
    floor: opts.floor ?? 'public',
    browsingLevel: allBrowsingLevelsFlag,
  });
  // Non-red hosts never get a hidden-by-level answer. A site-gated row is already dropped by
  // the loader; this return covers the remaining rows (e.g. PG-rated apps).
  if (!gated || !opts.redCapable) return null;
  const hidden = ratingHiddenByBrowsingLevel(gated.row.contentRating, opts.viewerBrowsingLevel);
  return hidden ? { contentRating: hidden } : null;
}

/**
 * The listing a public read may serve under exactly the public detail's gates, as its id and slug,
 * or null (missing and not-visible alike). For a surface that hangs off a listing's detail, such as
 * its published source view (`app-source-view.service`).
 */
export async function resolveStoreVisibleListingRef(
  input: GetAppListingDetailInput,
  opts: Parameters<typeof loadStoreVisibleListingRow>[1]
): Promise<{ id: string; slug: string } | null> {
  const gated = await loadStoreVisibleListingRow(input, opts);
  return gated ? { id: gated.row.id, slug: gated.row.slug } : null;
}

/**
 * The one approved, store-visible listing row a public detail read may serve, with its
 * visibility level — or null for a row this request may not see, indistinguishable from a
 * missing one. Every gate of the public detail lives here, shared by {@link getListingDetail}
 * and {@link getListingSocialImage}.
 */
async function loadStoreVisibleListingRow(
  input: GetAppListingDetailInput,
  opts: {
    redCapable: boolean;
    scope?: StoreVisibilityScope;
    floor: ListingAudienceFloor;
    /** Required (nullable) so no caller can forget it; missing reads as PG (no r/x). */
    browsingLevel: number | null | undefined;
  }
) {
  const { redCapable, floor } = opts;
  // 🔴 FAIL CLOSED on an absent / unrecognized scope — see listAvailableListings
  // (civitai#3983). Previously `opts.scope ?? 'full'`, which let an absent scope
  // reach a listing's full detail through the public REST endpoint.
  const scope = narrowStoreScope(opts.scope);
  // STORE-SCOPE `none` (default-closed): a caller with no store visibility gets
  // nothing — symmetric with the list path's `listingPublicVisibilityFilter('none')`
  // → FALSE. The v1 endpoints short-circuit `none` before calling this, but honor
  // the gate here too so a future non-endpoint caller passing `none` can't reach a
  // listing's detail.
  if (scope === 'none') return null;
  // Assert exactly-one selector in the SERVICE (the zod `.refine` only guards the
  // tRPC boundary, but this fn is exported). Neither → `findFirst({ slug:
  // undefined })` would return an ARBITRARY approved row (enumeration footgun);
  // both → ambiguous. Fail closed to null in either case.
  if (!input.id === !input.slug) return null;
  // `revisionOfId: null` is NOT redundant. ⚠️ An earlier version of this comment called it
  // "defense-in-depth … already excluded by the approved-only check below" — there IS no
  // approved-only check below any more: the level gate replaced it, and that gate can admit
  // a non-approved row. A shadow revision is a draft, so this term is now the only thing
  // keeping a shadow's staged, un-reviewed content out of a public detail read. Do not
  // remove it as redundant; the grid's twin comment was corrected in this same change.
  const where: Prisma.AppListingWhereInput = input.id
    ? { id: input.id, revisionOfId: null }
    : { slug: input.slug, revisionOfId: null };

  const row = await dbRead.appListing.findFirst({
    where,
    // `connectRequestedScopes` spread in for the DETAIL only — see the note at
    // `listingHydrateSelect` for why it must not live in the grid-shared select.
    select: { ...listingHydrateSelect, status: true, connectRequestedScopes: true },
  });
  if (!row) return null;
  // LEVEL GATE, in the app layer (like the AppBlock path) so a future caller can't reuse
  // this for a non-public path: a row this viewer's cohort may not see returns null
  // exactly like a missing one — never its data, and never a distinguishable refusal.
  //
  // 🔴 THE LEVEL IS READ SEPARATELY, AND IT CANNOT BE READ ANY OTHER WAY. `visibility` is
  // `// @no-type` in `schema.full.prisma`, so it is stripped from the generated client and
  // does not exist on the `appListing` delegate — naming it in any `select` is a compile
  // error. Deliberate: as an ordinary field it was emitted by every default
  // SELECT/RETURNING, which 500d off-site submit on the PR preview during the manual-apply
  // window. The guarded reader uses raw SQL.
  //
  // 🔴 AND AN UNAVAILABLE COLUMN NEEDS NO SPECIAL CASE HERE. `readListingVisibility` catches
  // the missing column and answers `visibility: null`, which `listingVisibleInStore` already
  // resolves to the pre-feature rule for the status — approved visible, non-approved not. An
  // earlier revision branched on `available` to reach the same answer; that branch is gone
  // because the two states genuinely coincide, and one route is easier to keep true than two.
  const level = await readListingVisibility(row.id, dbRead);
  // The level gate, then the STORE-SCOPE kind gate (under `public-external` an ONSITE
  // listing is indistinguishable from a missing one; gate on `kind`, never
  // `connectClientId`), then the DEPLOY-GATE (an onsite listing whose block never
  // deployed has no origin; `currentVersionDeployedAt` stays set while a new version
  // rebuilds), then the maturity gate (off a non-red host, or an r/x rating outside the viewer's
  // browsing level). Each returns null exactly like a missing row. They live in ONE pure predicate so the batch reader behind the viewer's
  // "My apps" home (`getStoreListingCandidates` → `buildMyApps`) applies the identical rule.
  if (
    !storeVisibleListingRowGate({
      row,
      visibility: level.visibility,
      scope,
      floor,
      redCapable,
      browsingLevel: opts.browsingLevel,
    })
  ) {
    return null;
  }
  return { row, visibility: level.visibility };
}

/**
 * Hydrate the PUBLIC collaborator byline for a listing: its ACCEPTED **and**
 * `displayed` collaborators, projected to the same `{id, username, image}` allowlist as
 * the creator chip.
 *
 * 🔴 KEYED ON THE LISTING, so it works for BOTH kinds. This read is the whole point of
 * the block→listing re-key: an OFF-SITE listing has no AppBlock, so while seats were
 * block-keyed its byline could only ever be empty.
 *
 * 🔴 CONSENT + OPT-IN, both load-bearing (enforced in `listDisplayedCollaboratorUserIds`):
 * a PENDING invitee must never appear publicly — otherwise anyone could attach a
 * stranger's name to their listing simply by inviting them — and an accepted
 * collaborator who opted out of the byline must not appear either.
 *
 * Returns `[]` when the manual-apply migration has not landed — so the public read is
 * byte-identical to today until both the table and a seat exist. The caller only ever
 * passes a PARENT listing id (shadow revisions are filtered out of every public read),
 * which is also the only id a seat can exist under.
 */
async function loadDisplayedCollaboratorChips(
  appListingId: string | null
): Promise<Array<{ id: number; username: string | null; image: string | null }>> {
  if (!appListingId) return [];
  const { listDisplayedCollaboratorUserIds } = await import(
    '~/server/services/blocks/app-access.service'
  );
  const userIds = await listDisplayedCollaboratorUserIds(appListingId);
  return inSeatOrder(userIds, await collaboratorUsersById(userIds));
}

type CollaboratorChipUser = { id: number; username: string | null; image: string | null };

/** One listing's chips in its seat order (`createdAt asc`), a user the read excluded left out. */
function inSeatOrder(
  seatOrder: readonly number[],
  byId: ReadonlyMap<number, CollaboratorChipUser>
): CollaboratorChipUser[] {
  return seatOrder
    .map((id) => byId.get(id))
    .filter((u): u is CollaboratorChipUser => u !== undefined);
}

/**
 * {@link loadDisplayedCollaboratorChips} for many listings, in two queries (the seats, then their
 * users): listing id → its byline, by the same seat and user rules. A listing with none is absent.
 * For the registry adapter's listing stream (`catalog-source.live.ts`).
 */
export async function loadDisplayedCollaboratorChipsMany(
  appListingIds: readonly string[]
): Promise<Map<string, CollaboratorChipUser[]>> {
  const { listDisplayedCollaboratorUserIdsMany } = await import(
    '~/server/services/blocks/app-access.service'
  );
  const seats = await listDisplayedCollaboratorUserIdsMany(appListingIds);
  const byId = await collaboratorUsersById([...new Set([...seats.values()].flat())]);
  const out = new Map<string, CollaboratorChipUser[]>();
  for (const [listingId, userIds] of seats) {
    const chips = inSeatOrder(userIds, byId);
    if (chips.length) out.set(listingId, chips);
  }
  return out;
}

/** The users of `userIds` a public byline may name, by id. */
async function collaboratorUsersById(
  userIds: readonly number[]
): Promise<Map<number, CollaboratorChipUser>> {
  if (userIds.length === 0) return new Map();
  // 🔴 EXPLICIT ALLOWLIST at the SELECT, not only at the projection. Two independent
  // narrowings: nothing but these four columns ever leaves the DB, and `creatorChip`
  // re-shapes them. Widening either alone cannot leak.
  // 🔴 BANNED AND DELETED ACCOUNTS ARE FILTERED OUT, EXPLICITLY.
  //
  // This is the read that puts a collaborator's name and avatar on a PUBLIC app page,
  // linked to their profile. Without these two clauses a banned user keeps that placement
  // indefinitely, and a deleted one fell out only INCIDENTALLY — `deleteUser` is a SOFT
  // delete that nulls `username` in the same transaction as `deletedAt`, and the chip
  // component skips username-less rows, which is luck, not a filter. (This comment said
  // "a hard delete" until 2026-10-04; there is no hard-delete path in `user.service.ts`,
  // and the distinction matters because the luck is the PII scrub, not row removal.)
  // Neither is something to leave to the render layer.
  //
  // 🔴 DELIBERATELY STRICTER THAN `creatorChip`, which has the same shape and is NOT
  // changed here. The two are different subjects: the creator IS the app's owner, whose
  // ban delists the app anyway, so their chip and the listing disappear together. A
  // COLLABORATOR is a third party — banning them must not require touching an app that
  // may be perfectly healthy and owned by someone else entirely.
  const users = await dbRead.user.findMany({
    where: { id: { in: [...userIds] }, bannedAt: null, deletedAt: null },
    // `deletedAt` is projected even though the `where` already excludes deleted rows: it makes
    // this chip satisfy the user-chip guard outright rather than needing a ledger exemption,
    // and it costs nothing — the column is read from the same heap tuple, no extra rows.
    select: { id: true, username: true, deletedAt: true, image: true },
  });
  return new Map(users.map((u: CollaboratorChipUser) => [u.id, u]));
}

// ---------------------------------------------------------------------------
// W13 POST-APPROVAL MOD MANAGEMENT — the moderator ALL-STATUS listings read.
//
// The mod management table's data source: listings across EVERY lifecycle status
// (draft|pending|approved|rejected|removed), with the fields the table + the
// per-row lifecycle actions need — NOT the public allowlist (this is mod-only, so
// it carries `status`, the owner chip, and the latest pending publish-request id
// so the Review action can open the existing off-site review modal). Keyset-
// paginated by the ULID `id` (a stable total order); mirrors the sibling mod-read
// queues' Prisma-cursor discipline. Shadow revision drafts are excluded.
// ---------------------------------------------------------------------------

/** A public creator/submitter chip (id/username/image only — the standard subset). */
export type ModerationUserChip = { id: number; username: string | null; image: string | null };

/** One row of the moderator all-status listings table (a single `AppListing`). */
export type ModerationListingRow = {
  id: string;
  slug: string;
  name: string;
  kind: ListingKind;
  status: string;
  category: string | null;
  contentRating: string | null;
  /** Off-site external-link target (for the review modal / a Visit affordance). */
  externalUrl: string | null;
  /** Backing AppBlock id (onsite), else null. */
  appBlockId: string | null;
  owner: ModerationUserChip | null;
  installCount: number;
  thumbsUpCount: number;
  thumbsDownCount: number;
  /**
   * The listing's LATEST pending publish request, when one exists (a pending
   * listing has one) — carries what the reused off-site review modal needs. Null
   * when nothing is pending review for this listing.
   */
  pendingRequest: {
    id: string;
    submittedAt: Date;
    changelog: string | null;
    /** The shared review chip — see the select. NOT `ModerationUserChip`, which is the
     *  listings table's own plain-text owner cell and carries no `deletedAt`. */
    submittedBy: ReviewSubmitterChip;
  } | null;
  /**
   * 🔴 ON-SITE ONLY, AND NOT THE SAME THING AS `pendingRequest`.
   *
   * `pendingRequest` above comes from the `AppListingPublishRequest` relation, whose
   * `appListingId` the schema documents as "On-site: NULL until approve". So for an on-site
   * PRE-APPROVAL DRAFT it is `null` no matter what — the live submission behind that row is an
   * `AppBlockPublishRequest`, joined to the listing by the shared `@unique` SLUG and by no
   * foreign key at all.
   *
   * This flag is that missing signal, resolved by a slug-keyed lookup. Without it the table
   * cannot tell an ABANDONED draft from one under active review, and offered the destructive
   * Purge action on both. Always `false` for an off-site row (whose requests do carry the FK).
   */
  hasPendingBlockRequest: boolean;
  /**
   * The author's beta declaration, so a moderator can SEE it.
   *
   * 🔴 A moderator cannot review what the store never shows them. Beta is a TRIVIAL patch
   * field — an author edits it in place with no re-review — so this table is the only
   * moderator surface on which the declaration and its free-text note appear at all, and
   * the delist/takedown actions in this same table are the remedy for an abusive one.
   *
   * Both `false`/`null` while the MANUAL-APPLY migration is outstanding — resolved through
   * the guarded batch read, never named in `moderationListingSelect`.
   */
  isBeta: boolean;
  betaMessage: string | null;
  /**
   * The moderator-set Official flag, which this table's toggle reads and writes. `false` also
   * while the manual-apply migration is outstanding — resolved through the guarded batch read
   * (`app-listing-official.service`), never named in `moderationListingSelect`.
   */
  isOfficial: boolean;
};

/**
 * The Prisma `select` for a moderation-table row. Includes `status` + the owner
 * chip + the metric counts + the SINGLE latest pending publish request (the
 * Review action's `publishRequestId` + the fields to build the modal's row).
 */
export const moderationListingSelect = {
  id: true,
  slug: true,
  name: true,
  kind: true,
  status: true,
  category: true,
  contentRating: true,
  externalUrl: true,
  appBlockId: true,
  user: { select: { id: true, username: true, image: true } },
  metric: { select: { installCount: true, thumbsUpCount: true, thumbsDownCount: true } },
  publishRequests: {
    where: { status: 'pending' },
    orderBy: { submittedAt: 'desc' },
    take: 1,
    select: {
      id: true,
      submittedAt: true,
      changelog: true,
      // 🔴 THE SHARED REVIEW CHIP, because this row reaches a REVIEW surface: it is handed to
      // the reused off-site review modal, which is the same modal the review queue opens.
      //
      // ⚠️ FORWARD-LOOKING, AND AN EARLIER VERSION OF THIS COMMENT OVERSTATED IT. That version
      // said the modal "renders the submitter through `UserAvatar` — and that BRANCHES on
      // `deletedAt`". It does not, today: `OffsiteReviewQueue` renders the submitter as plain
      // `{username ?? '#id'}` text and does not import `UserAvatar` at all, so a closed
      // account currently shows its verbatim username there and there is no profile link to
      // suppress. The field is carried so the chip MATCHES every other review read and the
      // branch is available the moment that cell adopts the shared component — which is the
      // stated direction, and the on-site half of the same list already made the move. Read
      // at face value the old wording answered "does this surface handle a deleted account?"
      // with a confident yes, which is how a gap stays closed to inspection.
      //
      // The `user` chip above is deliberately NOT widened: it is the listings table's own
      // owner cell, plain text, and a separate decision about a separate screen.
      submittedBy: { select: reviewUserChipSelect },
    },
  },
} satisfies Prisma.AppListingSelect;

type HydratedModerationRow = Prisma.AppListingGetPayload<{
  select: typeof moderationListingSelect;
}>;

/**
 * Project a hydrated moderation row → the {@link ModerationListingRow} DTO.
 *
 * `pendingBlockRequestSlugs` is the set of slugs with a live `AppBlockPublishRequest`,
 * resolved by the caller in one batched query (there is no FK to include). A caller that
 * cannot resolve it passes an empty set — see the 🔴 note on `hasPendingBlockRequest`, and
 * note that an empty set is the PERMISSIVE direction, so only the mod-table read (which does
 * resolve it) may drive a destructive affordance from this field.
 */
export function projectModerationListing(
  row: HydratedModerationRow,
  pendingBlockRequestSlugs: ReadonlySet<string> = new Set(),
  beta: ListingBetaRead = BETA_NOT_SET,
  isOfficial = false
): ModerationListingRow {
  const pending = row.publishRequests[0] ?? null;
  return {
    isOfficial,
    // 🔴 The note is carried ONLY when the flag is set — the same rule the public detail
    // projection applies, and for the same reason: a stale note from an author who turned
    // beta off is not something this table should show as current.
    isBeta: beta.isBeta,
    betaMessage: publicBetaMessage(beta),
    hasPendingBlockRequest: row.kind === 'onsite' && pendingBlockRequestSlugs.has(row.slug),
    id: row.id,
    slug: row.slug,
    name: row.name,
    kind: row.kind as ListingKind,
    status: row.status,
    category: row.category ?? null,
    contentRating: row.contentRating ?? null,
    externalUrl: row.externalUrl ?? null,
    appBlockId: row.appBlockId ?? null,
    owner: creatorChip(row.user),
    installCount: row.metric?.installCount ?? 0,
    thumbsUpCount: row.metric?.thumbsUpCount ?? 0,
    thumbsDownCount: row.metric?.thumbsDownCount ?? 0,
    pendingRequest: pending
      ? {
          id: pending.id,
          submittedAt: pending.submittedAt,
          changelog: pending.changelog ?? null,
          // 🔴 PASSED THROUGH WHOLE, not through `creatorChip`. That helper projects
          // `{ id, username, image }` EXPLICITLY, so it would drop the `deletedAt` the
          // select above exists to carry — a field the review modal branches on. An
          // explicit re-projection is exactly how this class of defect travels one layer
          // at a time, and it produces no type error on the way.
          submittedBy: pending.submittedBy,
        }
      : null,
  };
}

/**
 * The Prisma `where` fragment for the mod table's status filter, made
 * EFFECTIVE-STATUS-AWARE so display and filter agree on "awaiting first review".
 *
 * An external listing awaiting its FIRST review is stored as `status='draft'`
 * with a live pending publish request (see {@link effectiveModerationStatus}).
 *
 *   - undefined (all) → `{}` (no status constraint)
 *   - 'pending'       → real-pending OR a draft WITH a live pending request
 *   - 'draft'         → only TRUE orphan drafts (a draft with NO pending request,
 *                        so a draft-with-pending isn't double-listed under Draft)
 *   - anything else   → an exact `{ status }` match
 *
 * Pure, total. Returned as its own fragment so the caller composes it under `AND`
 * (this clause may itself be an `OR`, which would collide with the `search` `OR`).
 */
export function moderationStatusWhere(status: string | undefined): Prisma.AppListingWhereInput {
  if (!status) return {};
  if (status === 'pending') {
    return {
      OR: [
        { status: 'pending' },
        { status: 'draft', publishRequests: { some: { status: 'pending' } } },
      ],
    };
  }
  if (status === 'draft') {
    return { status: 'draft', publishRequests: { none: { status: 'pending' } } };
  }
  return { status };
}

/**
 * List listings across ALL lifecycle statuses for the mod management table.
 * Filters (all optional): `status`, `kind`, and a server-side `search` over
 * name/slug (case-insensitive). Keyset-paginated by the ULID `id` DESC (newest
 * first, a stable total order — the opaque cursor is the last row's id); bounded
 * to 50. Shadow revision drafts (`revisionOfId != null`) are never surfaced.
 */
export async function listAllListingsForModeration(
  input: ListAllListingsForModerationInput
): Promise<{ items: ModerationListingRow[]; nextCursor: string | null }> {
  const limit = Math.min(input.limit ?? 25, 50);
  const search = input.search?.trim();

  // Both the status filter and the search may each be an `OR` clause — composing
  // them via `AND` (dropping the empty ones) keeps both `OR`s alive instead of one
  // overwriting the other's `OR` key on the object.
  const statusClause = moderationStatusWhere(input.status);
  const searchClause: Prisma.AppListingWhereInput = search
    ? {
        OR: [
          { name: { contains: search, mode: 'insensitive' } },
          { slug: { contains: search, mode: 'insensitive' } },
        ],
      }
    : {};

  const where: Prisma.AppListingWhereInput = {
    // Never surface a SHADOW revision draft as its own row (mirrors the read path).
    revisionOfId: null,
    ...(input.kind ? { kind: input.kind } : {}),
    AND: [statusClause, searchClause].filter((c) => Object.keys(c).length > 0),
  };

  const rows = await dbRead.appListing.findMany({
    where,
    // `id` is `apl_<ULID>` → lexicographically creation-ordered, so `id DESC` is
    // both "newest first" AND a stable total keyset (id is unique).
    orderBy: { id: 'desc' },
    take: limit + 1,
    ...(input.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
    select: moderationListingSelect,
  });

  const hasNext = rows.length > limit;
  const page = hasNext ? rows.slice(0, limit) : rows;

  // 🔴 The on-site "is this draft under review?" signal, which no `include` can supply: an
  // on-site `AppBlockPublishRequest` is joined to its listing by the shared `@unique` SLUG
  // and carries no FK (`AppListingPublishRequest.appListingId` is "On-site: NULL until
  // approve"). One batched query over just this page's on-site slugs, so it stays O(1) reads
  // regardless of page size and costs nothing on an all-off-site page.
  const onsiteSlugs = page.filter((r) => r.kind === 'onsite').map((r) => r.slug);
  const pendingBlockRequestSlugs = new Set<string>(
    onsiteSlugs.length
      ? (
          await dbRead.appBlockPublishRequest.findMany({
            where: { slug: { in: onsiteSlugs }, status: 'pending' },
            select: { slug: true },
          })
        ).map((r: { slug: string }) => r.slug)
      : []
  );

  // ONE batched guarded read for this page's beta declaration — never a column in
  // `moderationListingSelect`, which would 500 the whole mod table until a human runs the
  // migration. Same O(1)-per-page shape as the on-site pending-request lookup above.
  const pageIds = page.map((r: { id: string }) => r.id);
  const [betaById, officialIds] = await Promise.all([
    readListingBetaManyForRender(pageIds, dbRead),
    // The Official flag the row's toggle shows — same batched, degrading posture as beta.
    readListingOfficialManyForRender(pageIds, dbRead),
  ]);

  const items = page.map((r) =>
    projectModerationListing(
      r,
      pendingBlockRequestSlugs,
      betaById.get(r.id) ?? BETA_NOT_SET,
      officialIds.has(r.id)
    )
  );
  return { items, nextCursor: hasNext ? items[items.length - 1].id : null };
}
