import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import { APP_DEVELOPER_TERMS_VERSION } from '~/shared/constants/app-developer-terms.constants';

import {
  addListingScreenshotSchema,
  appListingAuthoringContextSchema,
  assetScanStatusesSchema,
  backfillListingAssetsSchema,
  listingAssetsQuerySchema,
  getPublishedSourceSchema,
  setAppSourcePublicSchema,
  removeListingScreenshotSchema,
  reorderListingScreenshotsSchema,
  setListingCoverSchema,
  setListingIconSchema,
  setListingRedMediaSchema,
  updateListingScreenshotCaptionSchema,
} from '~/server/schema/blocks/app-listing.schema';
import {
  getAppListingDetailSchema,
  getForkSessionSchema,
  getWorkTargetSchema,
  toWorkListingRef,
  workListingRefSchema,
  listAllListingsForModerationSchema,
  listAppListingsSchema,
  listListingForksSchema,
  getDeveloperTrackRecordSchema,
  myAppsHideInputSchema,
  startForkSchema,
  type ListingForksPage,
  type DeveloperTrackRecord,
} from '~/server/schema/blocks/app-listing-read.schema';
import { FORK_SETTING_DISABLED_MESSAGE } from '~/shared/constants/app-fork.constants';
import {
  getMyAppListingReviewSchema,
  listAppListingReviewsSchema,
  setAppListingReviewExcludeSchema,
  upsertAppListingReviewSchema,
} from '~/server/schema/blocks/app-listing-review.schema';
import {
  approveExternalRequestSchema,
  beginListingRevisionSchema,
  getMyListingForAppSchema,
  getMyListingForEditSchema,
  listMySubmissionsSchema,
  listOffsiteRequestsSchema,
  persistListingAssetImageSchema,
  rejectExternalRequestSchema,
  setListingVisibilitySchema,
  submitExternalListingSchema,
  submitListingRevisionSchema,
  updateListingSchema,
  updateRevisionDraftSchema,
  withdrawExternalRequestSchema,
} from '~/server/schema/blocks/offsite-listing.schema';
import {
  fetchListingMetaSchema,
  ingestListingAssetFromDataUriSchema,
  ingestListingAssetFromUrlSchema,
} from '~/server/schema/blocks/listing-meta.schema';
import {
  claimListingSchema,
  delistListingSchema,
  dismissReportSchema,
  listListingReportsSchema,
  listModerationEventsSchema,
  listMyListingModerationEventsSchema,
  purgeListingSchema,
  relistListingSchema,
  reportListingSchema,
  republishOwnListingSchema,
  resetListingToPendingSchema,
  resolveReportSchema,
  retryConnectOfflineCutSchema,
  setListingOfficialSchema,
  setListingVisibilityAsModeratorSchema,
  unpublishOwnListingSchema,
} from '~/server/schema/blocks/offsite-moderation.schema';
import { messageAppOwnerSchema } from '~/server/schema/blocks/app-moderator-message.schema';
import { assistantListingReadSchema } from '~/server/schema/blocks/assistant-listing.schema';
import {
  getPublicReleaseNotesSchema,
  releaseNotesRequestSchema,
  updateReleaseNotesSchema,
} from '~/server/schema/blocks/app-release-notes.schema';
import {
  postReviewMessageSchema,
  reviewThreadSubjectSchema,
} from '~/server/schema/blocks/app-review-thread.schema';
import {
  listSubListingQueueSchema,
  moderateSubListingSchema,
  withdrawMyCatalogSubListingSchema,
} from '~/server/schema/blocks/app-sub-listing.schema';
import { rateLimit } from '~/server/middleware.trpc';
import { ACTION_UNAVAILABLE_WHILE_IMPERSONATING } from '~/server/auth/refuse-while-impersonating';
import {
  recordStoreScopeApplied,
  type StoreScopeEntrypoint,
} from '~/server/prom/store-scope.metrics';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { narrowStoreScope } from '~/shared/utils/store-visibility-scope';
// TYPE-only: the service itself stays a lazy `await import()` in every proc below.
import type { ListingViewer } from '~/server/services/blocks/app-listing.service';
import {
  isListingAudienceFloor,
  type ListingAudienceFloor,
} from '~/shared/utils/app-listing-visibility';
import { enforceAppBlocksAuthorFlag } from '~/server/trpc/app-blocks-author.middleware';
import {
  isAppBlocksEnabled,
  resolveStoreVisibilityScope,
  resolveViewerAudienceFloor,
  type StoreVisibilityScope,
} from '~/server/services/app-blocks-flag';
import {
  appDeveloperProcedure,
  guardedProcedure,
  isFlagProtected,
  middleware,
  rejectImpersonation,
  moderatorProcedure,
  protectedProcedure,
  publicProcedure,
  router,
} from '~/server/trpc';
import { throwAuthorizationError, throwNotFoundError } from '~/server/utils/errorHandling';
import type { Context } from '~/server/createContext';
import { actsAsModerator } from '~/server/utils/image-media-visibility';

/** Moderator authority on the listing editor needs a session or full-access key, never an app-scoped token. */
const listingEditorUser = (ctx: Context) => ({ ...ctx.user!, isModerator: actsAsModerator(ctx) });
import { isRedCapableHost } from '~/server/utils/server-domain';
import { getRequestBrowsingLevel } from '~/server/utils/browsing-level';
import {
  appRateLimitMeta,
  rateLimitedTrpcError,
  rateLimitMetaOfServiceError,
} from '~/server/utils/app-rate-limit';
import { usageLimits } from '~/shared/constants/usage-limits';

const LISTING_REFUSED = "App listings can't be changed while impersonating";
const TERMS_REFUSED = "The App Developer Terms can't be accepted while impersonating";
const REVIEW_MESSAGE_REFUSED = "App review messages can't be sent while impersonating";
const UNPUBLISH_REFUSED =
  "App listings can't be unpublished or republished while impersonating; use the moderator delist or relist action";
const VISIBILITY_REFUSED =
  "App listing visibility can't be changed while impersonating; use the moderator visibility action";

/**
 * App Store Listings (W13) — asset pipeline + off-site submission router (NEW
 * router, locked decision §5.1 — NOT an extension of `blocks.router`). All procs
 * are DARK and additive: owner-scoped (mod override) creator asset management, a
 * mod-only placeholder backfill, the P2a unified store read path, and (P3a) the
 * off-site submission flow. No UI in P3a.
 *
 * Flag gates (three tiers):
 *   - `enforceAppBlocksAuthorFlag` (`app-blocks-author`) — the AUTHOR gate on the
 *     creator asset-CRUD procs + the off-site submit/withdraw/my-submissions
 *     procs (mods + app-dev-testers). Widened from mod-only in P3a so a dev-tester
 *     can manage their OWN listing's assets + submit off-site apps; the
 *     service-layer owner check still bounds every mutation to the caller.
 *   - `moderatorProcedure` (+ `enforceAppBlocksFlag` on backfill) — the mod-only
 *     backfill + the read-only off-site review-queue lists.
 *   - `enforceAppListingsReadFlag` (`app-listings`, OR-falling-back to
 *     `app-blocks-enabled`) — the DARK public store read path (empty page /
 *     NOT_FOUND until the segment widens at cutover).
 */
const enforceAppBlocksFlag = middleware(async ({ ctx, next }) => {
  if (await isAppBlocksEnabled({ user: ctx.user })) return next();
  throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Apps are not enabled' });
});

/**
 * Token-scope gate for the OWNER-SCOPED listing procs the civitai CLI drives
 * (`civitai app listing set-icon/set-cover/add-screenshot/rm-screenshot/reorder/status`,
 * civitai/cli#186; and `civitai app doctor` — the listing-problems read + its fixes).
 *
 * 🔴 THE SET IS NO LONGER "MEDIA" — the name is kept because it is referenced from the
 * CLI-side docs, but the membership rule is broader and is stated here so a future
 * annotation is a decision rather than a copy: a proc may carry this meta iff it is
 * OWNER-OR-SEAT bound independently of token scope, writes only author-owned state, and
 * (for an approved listing) routes material change through the shadow-revision model.
 * `listMine` + `getAssets` (the doctor READS) and `updateListing` +
 * `updateRevisionDraft` (its FIXES) joined on exactly that test; each states its own
 * verdict at its own site.
 *
 * The CLI acts as the caller over the SCOPED OAuth access token `civitai login` mints
 * (`UserRead | AppBlocksSubmit | AppBlocksDevTunnel`) — NOT a Full personal API key.
 * `enforceTokenScope` (`server/services/oauth/enforce-token-scope.ts`) treats an
 * UN-annotated proc as implicitly requiring `TokenScope.Full`; the CLI token is not
 * Full and lacks bits 0..24, so every un-annotated proc here 403s it today (the same
 * trap `startDevTunnel` faced). Annotating with `AppBlocksSubmit` (bit 25 — a bit the
 * CLI token already carries) makes them reachable by that token.
 *
 * 🔴 No regression to the Full-personal-key path: `enforceTokenScope` skips the scope
 * check for a cookie session or a Full personal API key (`isSessionOrFullUserKey`), so
 * both STILL pass regardless of this meta — `hasScope(Full, AppBlocksSubmit)` (false,
 * since `Full` deliberately excludes bit 25) is never evaluated for them. A Full OAuth
 * token is not exempt: it needs bit 25 here, as the author gate requires anyway.
 *
 * ADDITIVE, never loosening: each proc keeps its `appDeveloperProcedure` /
 * `protectedProcedure + enforceAppBlocksAuthorFlag` author-cohort gate and the
 * service-layer owner checks (`assertOwnerAssetEditable`, owner-bound `userId`). This is
 * one more gate the token must clear, applied only to owner-scoped procs — no MOD-ONLY
 * proc is annotated. Mirrors `blocks.router` `startDevTunnel`/`stopDevTunnel`
 * (`AppBlocksDevTunnel`).
 *
 * 🔴 THAT CLAIM NEEDS A QUALIFIER AND THE EARLIER WORDING ("no mod-only or CROSS-USER
 * proc is annotated") DID NOT CARRY IT: **the gate behind this set is NOT UNIFORM**, so
 * do not reason about one member from another. Derived by tracing every member (not by
 * pattern), the three shapes are:
 *
 *   1. MOD-BYPASSING, via `app-listing-assets::loadOwnedListing`, which short-circuits
 *      the ownership check for `user.isModerator` — disagreement D1 in
 *      `app-access.call-site-ledger.test.ts`, where sibling gates deliberately disagree
 *      about the bypass. Reached by `setIcon`, `setCover`, `setRedMedia`,
 *      `addScreenshot`, `reorderScreenshots` (directly / via `resolveOwnerAssetEditTarget`) and
 *      by `updateScreenshotCaption`, `removeScreenshot` (via `resolveOwnerScreenshotTarget`).
 *      `getAssetScanStatuses` carries its OWN equivalent (`user.isModerator ? {} :
 *      { userId: user.id }`). Eight members.
 *   2. NO LISTING GATE AT ALL, caller-bound: `persistAssetImage`,
 *      `ingestAssetFromDataUri` create an `Image` owned by the caller and take no
 *      listing id. No bypass to have.
 *   3. NO MOD OVERRIDE, via `listing-revision::loadOwnedEditableListing`:
 *      `getMyListingForEdit`, `getMyListingForApp`, `beginListingRevision`,
 *      `submitListingRevision`, `updateListing`, `updateRevisionDraft`.
 *
 * Moderator authority on the shape-1 members needs a session or a full-access personal key
 * (`listingEditorUser`, the same rule as the details procs); any other token acts as its user.
 *
 * `getAssets` is NOT in this set: it is a pure READ whose whole payload is already reachable
 * from procs in this set, so annotating it buys nothing. New annotations are
 * decided on that basis — what the proc ADDS, weighed against which gate it sits behind —
 * never by copying a sibling's `.meta(...)`.
 */
const listingMediaCliScope = { requiredScope: TokenScope.AppBlocksSubmit } as const;

/**
 * Flag gate for the P2a PUBLIC READ procs (unified store). Anon-CAPABLE but DARK
 * until launch: it resolves a STORE VISIBILITY SCOPE onto ctx (`_storeScope`) that
 * the 3 read procs branch on — `none` returns an EMPTY page / NOT_FOUND (never an
 * error, mirroring `blocks.router`'s read gate) rather than throwing.
 *
 * ## External-before-onsite GA (Phase 1) — the kind-aware scope
 *
 * `resolveStoreVisibilityScope(ctx.user)` returns:
 *   - `full`            — mods + app-dev-testers (`isAppListingsEnabled`, itself
 *     OR-falling-back to `isAppBlocksEnabled`): sees ALL kinds, byte-identical to
 *     today.
 *   - `public-external` — the NEW global `app-listings-public-external` flag is on:
 *     an anon/non-privileged viewer sees ONLY `kind='offsite'` listings (both
 *     sub-kinds). Onsite App Blocks stay hidden. Threaded into the data-layer kind
 *     predicate + the detail/reviews kind gate — the load-bearing boundary.
 *   - `none`            — neither flag → dark (today's public default).
 *
 * 🔴 DARK / INERT as-merged: `app-listings-public-external` does NOT exist in Flipt
 * yet, so a mod/tester still resolves `full` and everyone else `none` — ZERO change
 * until that flag is created + enabled in a later phase. The AUTHOR gate
 * (`enforceAppBlocksAuthorFlag`) + the mod-only backfill (`enforceAppBlocksFlag`)
 * stay on their existing flags — authoring is a separate axis from viewing.
 *
 * 🔴 The review WRITE gate (`enforceAppListingsWriteFlag`) USED to be listed here
 * too, on the reasoning that "the public-external axis is READ-only". That was the
 * defect: reviewing is a WRITE the read scope authorises, so leaving it on
 * `isAppListingsEnabled` locked the external-only cohort out of reviewing the very
 * listings this scope showed them. It now resolves the SAME scope and applies the
 * same kind rule — see that gate's own header.
 */
const enforceAppListingsReadFlag = middleware(async ({ ctx, next }) => {
  // 🔴 TWO INDEPENDENT AXES, RESOLVED TOGETHER AND ANDed BY THE DATA LAYER. The scope is
  // the SURFACE question (may this viewer see the store, and which kinds); the floor is the
  // per-listing COHORT question (which visibility levels admit them). Resolving them in one
  // middleware is what stops a proc from applying one and forgetting the other — the
  // "sees the affordance, 403s on submit" class this file's write gate records.
  const [_storeScope, _audienceFloor] = await Promise.all([
    resolveStoreVisibilityScope({ user: ctx.user }),
    resolveViewerAudienceFloor({ user: ctx.user }),
  ]);
  return next({ ctx: { _storeScope, _audienceFloor } });
});

/**
 * Store WRITE gate for the review procs (`upsertReview` / `getMyReview` — the
 * COMPLETE set; `git grep enforceAppListingsWriteFlag` before adding a third).
 *
 * Mirrors `enforceAppBlocksFlag`'s HARD-THROW shape (a write with the store dark
 * must REJECT, not soft-fail like the read gate), but keyed on
 * `resolveStoreVisibilityScope` — the SAME resolver the read gate
 * (`enforceAppListingsReadFlag`) uses — and the resolved scope is threaded onto
 * ctx so each proc applies the shared KIND rule
 * ({@link scopeAdmitsListingKind}) exactly as the read path's data-layer
 * predicate does. `none` is the only scope this gate itself rejects.
 *
 * ## Why it is no longer keyed on a flag — the original reasoning, and how it failed
 *
 * This gate used to be `if (await isAppListingsEnabled({ user: ctx.user }))`, and
 * the comment justifying that read:
 *
 * > "This keeps the review WRITEs (`upsertReview`/`getMyReview`) on the SAME flag
 * > as the store visibility + reviews read path (`enforceAppListingsReadFlag`), so
 * > once `app-listings` widens independently of the held block-runtime gate, a
 * > viewer who can SEE the review affordance can also submit — instead of seeing
 * > the button and 403-ing on write."
 *
 * 🔴 The GOAL was right and is kept verbatim below; the MECHANISM was a bet that
 * the store would widen by widening `app-listings`, and it did not. It widened via
 * a THIRD flag plus a scope resolver: `app-listings-public-external` →
 * `resolveStoreVisibilityScope` → `public-external`. The read path moved onto the
 * scope; this gate stayed on the flag. `isAppListingsEnabled` is
 * `app-listings || app-blocks-enabled` and the external-only tester cohort holds
 * NEITHER, so its members reached an offsite listing's detail page, saw the review
 * button the read scope had legitimately shown them, and got
 * `UNAUTHORIZED: Apps are not enabled` on submit — the exact failure the comment
 * was written to prevent, arrived at by the route it did not anticipate.
 *
 * The lesson, and the reason the quotation is preserved rather than deleted:
 * "same flag as the read path" was a PROXY for "same admission rule as the read
 * path". The proxy held only while the read path was itself a flag check. Key the
 * write on whatever the read path actually branches on — today the scope.
 *
 * INVARIANT (kept): a viewer who can SEE the review affordance can submit, and a
 * viewer who cannot is not shown it. The client half is `useCanReviewListing`,
 * which applies the same `scopeAdmitsListingKind` rule.
 *
 * Zero change for the existing cohort: a mod / app-dev-tester resolves `full`
 * (axis 1 of the resolver IS `isAppListingsEnabled`), which admits every kind — so
 * their behaviour is byte-identical to the flag check this replaces.
 */
const enforceAppListingsWriteFlag = middleware(async ({ ctx, next }) => {
  const _storeScope = await resolveStoreVisibilityScope({ user: ctx.user });
  if (_storeScope === 'none') {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Apps are not enabled' });
  }
  return next({ ctx: { _storeScope } });
});

/**
 * Red-capable host check — maturity is a HOST property (independent of moderator
 * status), so even a mod on civitai.com does not see mature (r/x) listings in
 * these viewer-facing reads. Fail-closed: a missing host → false (SFW only).
 * Mirrors `blocks.router`'s `isRedCapableRequest`.
 */
function isRedCapableRequest(ctx: { req?: { headers?: { host?: string } } }): boolean {
  return isRedCapableHost(ctx.req?.headers?.host);
}

/**
 * Read the visibility scope `enforceAppListingsReadFlag` put on ctx, RECORDING what
 * this entry point actually branched on.
 *
 * 🔴 The record happens BEFORE the `?? 'none'` fallback, and that ordering is the
 * point. The fallback is correct (an absent scope must fail CLOSED), but it also
 * erases the difference between "the resolver said `none`" and "no scope ever
 * reached this procedure" — two very different faults that produce the identical
 * `{ items: [] }`. civitai#3983 was stuck on exactly that ambiguity for the whole
 * investigation. `recordStoreScopeApplied` keeps them apart (`none` vs `absent`).
 */
function applyStoreScope(ctx: unknown, entrypoint: StoreScopeEntrypoint): StoreVisibilityScope {
  const raw = (ctx as { _storeScope?: unknown })._storeScope;
  recordStoreScopeApplied(raw as string | undefined, entrypoint);
  // 🔴 `raw ?? 'none'` already failed closed for a MISSING scope; `narrowStoreScope`
  // extends that to any value outside the closed set (a typo, a scope from a newer
  // branch this build cannot interpret), and — the point of consolidating it — makes
  // this branch and the two REST handlers apply the SAME rule instead of three
  // independently-written defaults that disagreed (civitai#3983).
  return narrowStoreScope(raw);
}

/**
 * Read the audience floor `enforceAppListingsReadFlag` put on ctx, FAILING CLOSED.
 *
 * 🔴 THE FAIL-CLOSED VALUE IS `public`, WHICH READS BACKWARDS. The floor is the NARROWEST
 * level that admits the viewer, so the WIDEST level is the weakest grant: a floor of
 * `public` admits only listings whose owner marked them public, which is the least a cohort
 * can see. An absent or uninterpretable value therefore narrows to `public`, exactly as an
 * absent scope narrows to `none` — a default is an authorization decision, and this is the
 * only safe one.
 */
function applyAudienceFloor(ctx: unknown): ListingAudienceFloor {
  const raw = (ctx as { _audienceFloor?: unknown })._audienceFloor;
  return isListingAudienceFloor(raw) ? raw : 'public';
}

/**
 * Read BOTH store gates for one entry point, and record what it actually branched on.
 *
 * 🔴 ONE READER FOR TWO GATES, AND THE CONSOLIDATION IS THE GUARD. A proc that applies the
 * surface scope and forgets the audience floor is the "sees the affordance, 403s on submit"
 * class this file's write gate already records — and it would be invisible, because an
 * omitted floor defaults to `public` and simply returns a shorter grid. Returning them
 * together means a caller cannot take one without the other.
 *
 * 🔴 AND THE FLOOR IS INSTRUMENTED, not just defaulted. `store-scope.metrics` exists
 * because this gate class is SILENT: for the whole of civitai#3983, "resolved `none`" and
 * "no scope ever arrived" produced byte-identical responses. The floor reproduces that
 * ambiguity exactly — `public` is both the fail-closed default and a legitimate answer — so
 * it rides the SAME `applied` counter as a third label rather than a parallel pair, and is
 * recorded BEFORE the `?? 'public'` narrowing that would erase the distinction.
 */
function applyStoreGates(
  ctx: unknown,
  entrypoint: StoreScopeEntrypoint
): { scope: StoreVisibilityScope; floor: ListingAudienceFloor } {
  const rawScope = (ctx as { _storeScope?: unknown })._storeScope;
  const rawFloor = (ctx as { _audienceFloor?: unknown })._audienceFloor;
  recordStoreScopeApplied(
    rawScope as string | undefined,
    entrypoint,
    rawFloor as string | undefined
  );
  return { scope: narrowStoreScope(rawScope), floor: applyAudienceFloor(ctx) };
}

/**
 * The viewer the store reads use for the viewer-scoped `restrictedAudience` field. Read
 * from the server-stamped session only — `isModerator` is the same flag
 * `resolveViewerAudienceFloor` trusts.
 */
function listingViewerFromCtx(ctx: {
  user?: { id: number; isModerator?: boolean | null };
}): ListingViewer {
  return { userId: ctx.user?.id ?? null, isModerator: ctx.user?.isModerator === true };
}

/**
 * The listing `slug` names, when this request may see its store detail (the detail's own gates);
 * `null` otherwise, as for a missing app.
 */
async function storeVisibleListingRef(
  ctx: Context,
  slug: string
): Promise<{ id: string; slug: string } | null> {
  const { scope, floor } = applyStoreGates(ctx, 'trpc-detail');
  if (scope === 'none') return null;
  const { resolveStoreVisibleListingRef } = await import(
    '~/server/services/blocks/app-listing.service'
  );
  return resolveStoreVisibleListingRef(
    { slug },
    {
      redCapable: isRedCapableRequest(ctx),
      scope,
      floor,
      browsingLevel: getRequestBrowsingLevel(ctx),
    }
  );
}

/** Map a `SubListingError` (duck-typed, so the service stays a lazy import) to TRPC. */
function mapSubListingError(err: unknown): TRPCError {
  if (err instanceof TRPCError) return err;
  if (err instanceof Error && err.name === 'SubListingError') {
    const status = (err as { status?: unknown }).status;
    // Every 429 the service raises carries its meta (`subListingRateLimited`).
    if (status === 429) {
      return rateLimitedTrpcError(
        rateLimitMetaOfServiceError(err) ?? appRateLimitMeta('apps.store-item-writes', 60),
        err.message
      );
    }
    const code =
      status === 403
        ? 'FORBIDDEN'
        : status === 404
        ? 'NOT_FOUND'
        : status === 409
        ? 'CONFLICT'
        : status === 503
        ? 'SERVICE_UNAVAILABLE'
        : 'BAD_REQUEST';
    return new TRPCError({ code, message: err.message, cause: err });
  }
  return new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Unexpected error', cause: err });
}

/**
 * Map a thrown off-site SERVICE error to the correct TRPC error for the mod client.
 *
 *   - A `TRPCError` the service already shaped (BAD_REQUEST: assets-incomplete /
 *     invalid stored URL / reason-length) passes THROUGH unchanged.
 *   - A typed `OffsiteRequestError` (P3a) OR `OffsiteModerationError` (P3b report/
 *     delist/claim) maps to its precise TRPC code (`NOT_FOUND`→NOT_FOUND,
 *     `NOT_OWNED`→FORBIDDEN, `ALREADY_REPORTED`→CONFLICT, `NOT_PENDING`/
 *     `NOT_REPORTABLE`/other→BAD_REQUEST). It is DUCK-TYPED on `name` + `code` so
 *     the router never has to eagerly `import` the service module (services are
 *     loaded via dynamic `import()` to keep the Prisma client out of the router's
 *     import graph).
 *   - Anything else is an UNEXPECTED infra/Prisma failure → INTERNAL_SERVER_ERROR
 *     with a GENERIC message; the raw error is preserved only on `cause` (for the
 *     central server-fault logger) and NEVER surfaced to the client.
 *
 * Replaces the previous blanket `BAD_REQUEST + (err as Error).message`, which both
 * mis-coded typed failures and leaked raw infra messages to moderators.
 */
/**
 * After an off-site decision lands, tear down any agent review of that request (connect lane).
 * Fire-and-forget and never rejects: the decision is the response, the teardown is hygiene.
 */
function teardownConnectAgentReviewAfterDecision(publishRequestId: string): Promise<void> {
  return import('~/server/services/blocks/connect-agent-review.service')
    .then((m) => m.teardownConnectAgentReview(publishRequestId))
    .catch(() => undefined);
}

function mapOffsiteError(err: unknown): TRPCError {
  if (err instanceof TRPCError) return err;
  if (err instanceof Error && err.name === 'PublishRequestHeldError')
    return new TRPCError({ code: 'PRECONDITION_FAILED', message: err.message, cause: err });
  if (
    err instanceof Error &&
    (err.name === 'OffsiteRequestError' ||
      err.name === 'OffsiteModerationError' ||
      // Moderator → developer messaging. Duck-typed like its two siblings so the
      // service stays out of this router's STATIC import graph, and mapped HERE
      // rather than in a second mapper — a private `mapModMessageError` would be a
      // fourth spelling of the same code→TRPCError table, and the shapes that drift
      // between such copies are exactly the ones nobody re-reads (an unmapped code
      // silently becomes BAD_REQUEST).
      err.name === 'AppModeratorMessageError' ||
      // The review reply thread (NOT_FOUND, INVALID_TEXT, BLOCKED_LINK, BLOCKED_CONTENT).
      err.name === 'AppReviewThreadError') &&
    typeof (err as { code?: unknown }).code === 'string'
  ) {
    const code = (err as { code?: unknown }).code as string;
    // 🔴 An exhausted quota must NOT fall through to the BAD_REQUEST default.
    // BAD_REQUEST reads to a caller as "your input was wrong" and carries no
    // retry semantics, so a mod who hit the hourly ceiling would be told to fix
    // a message that is fine. TOO_MANY_REQUESTS (with the refusal's meta) is the
    // honest answer and is what the sibling mod-only limiter
    // (`blocks.retriggerBuild`) already returns.
    if (code === 'RATE_LIMITED') {
      return rateLimitedTrpcError(
        rateLimitMetaOfServiceError(err) ?? appRateLimitMeta('apps.moderator-messages', 60),
        err.message
      );
    }
    const trpcCode =
      code === 'NOT_FOUND'
        ? 'NOT_FOUND'
        : code === 'NOT_OWNED' || code === 'FORBIDDEN'
        ? 'FORBIDDEN'
        : code === 'ALREADY_REPORTED'
        ? 'CONFLICT'
        : // 🔴 MAPPED EXPLICITLY even though it lands on the same TRPC code as the
        // default. The default is a FALLTHROUGH, and this table's own note above warns
        // that an unmapped code silently becomes BAD_REQUEST — so an entry here is the
        // difference between "we decided" and "nobody looked". BAD_REQUEST is the honest
        // code: the caller's AUTHORITY is fine (they own the listing and may edit it),
        // it is the specific field in this specific state that is refused, and the
        // message names the field and the way forward. FORBIDDEN would read as "you may
        // not edit this listing", which is exactly the false attribution this arc exists
        // to remove.
        code === 'MATERIAL_CHANGE_BLOCKED'
        ? 'BAD_REQUEST'
        : 'BAD_REQUEST';
    return new TRPCError({ code: trpcCode, message: err.message, cause: err });
  }
  return new TRPCError({
    code: 'INTERNAL_SERVER_ERROR',
    message: 'An unexpected error occurred while processing the request. Please try again later.',
    cause: err,
  });
}

/**
 * The reply thread on an app review decision. Every read and write of `app_review_messages` is
 * behind the `appReviewReplies` flag (the table is applied by hand), checked here before the
 * service is loaded. Who may read or post is the service's participant check: the request's
 * developer side, or a moderator; anyone else gets NOT_FOUND.
 */
const reviewThreadProcedure = protectedProcedure.use(isFlagProtected('appReviewReplies'));
const reviewThreadModeratorProcedure = moderatorProcedure.use(isFlagProtected('appReviewReplies'));

export const appListingsRouter = router({
  /**
   * Owner/mod read of a listing's current assets (creator dashboard).
   *
   * Deliberately NOT `listingMediaCliScope`: `app doctor` does not need it — every datum it
   * wanted is already on annotated procs (`listMine.problems[]` for the advisory +
   * `hasBlockedAsset` / `hasPendingScan` / completeness equivalents; `getMyListingForEdit` /
   * `getMyListingForApp` for per-screenshot `{id, imageId, order, caption}`;
   * `getAssetScanStatuses` for per-image scan state).
   *
   * `app-listings.router.cli-scope.test.ts` asserts a scoped OAuth token is REFUSED here,
   * so the exclusion is behaviourally pinned rather than left to this comment.
   */
  getAssets: protectedProcedure
    .use(enforceAppBlocksAuthorFlag)
    .input(listingAssetsQuerySchema)
    .query(async ({ ctx, input }) => {
      const { getListingAssets } = await import(
        '~/server/services/blocks/app-listing-assets.service'
      );
      return getListingAssets({ listingId: input.listingId }, listingEditorUser(ctx));
    }),

  /**
   * MOD-ONLY: project a SHADOW / pending listing (by its `appListingId` — carried on
   * the review row) into the SAME `ListingCard` + `ListingDetail` store shapes the
   * public `getAppDetail` serves, so the moderator review surface can render the app's
   * REAL media (icon / cover / screenshots) + scalars in store layout BEFORE approval.
   * Read-only, `moderatorProcedure`-gated (the whole review surface is mod-only), NOT
   * status-filtered (unlike the public approved-only read). Returns `null` for an
   * unknown id → the client falls back to a placeholder-art layout preview.
   */
  getListingPreviewForReview: moderatorProcedure
    .input(listingAssetsQuerySchema)
    .query(async ({ ctx, input }) => {
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError('Listing review preview is restricted to civitai team');
      }
      const { getListingPreviewForReview } = await import(
        '~/server/services/blocks/app-listing.service'
      );
      return getListingPreviewForReview({ listingId: input.listingId });
    }),

  /**
   * Poll the scan status of freshly-attached asset images. The listing-media step
   * attaches an in-flight image IMMEDIATELY (the server stores the pending id), then
   * polls THIS to flip a per-asset "Scanning…" badge to "Scanned" / "Blocked". Owner-
   * scoped in the service (a moderator acting as one reads any; a not-owned id is silently
   * omitted).
   */
  getAssetScanStatuses: protectedProcedure
    .meta(listingMediaCliScope)
    .use(enforceAppBlocksAuthorFlag)
    .input(assetScanStatusesSchema)
    .query(async ({ ctx, input }) => {
      const { getAssetScanStatuses } = await import(
        '~/server/services/blocks/app-listing-assets.service'
      );
      return getAssetScanStatuses(input.imageIds, listingEditorUser(ctx));
    }),

  // -------------------------------------------------------------------------
  // OWNER ASSET MUTATIONS.
  //
  // 🔴 ALL SEVEN MAP THROUGH `mapOffsiteError`. Under LAZY shadow-revision minting each
  // of these calls `resolveOwnerAssetEditTarget` → `beginListingRevision`, which
  // throws a typed `OffsiteRequestError` (a plain `Error` subclass, NOT a
  // `TRPCError`) — e.g. `INVALID_REVISION` when a moderator delists the listing
  // between the client's read and this write, or the 'failed to open a revision
  // draft' race. Unwrapped, those surfaced as an opaque 500 with a generic message
  // instead of the typed, actionable one; the escape only exists because the mint
  // moved onto this path. `TRPCError`s the service already shaped (the asset
  // validators, the fail-closed row-id re-map) pass straight through.
  // -------------------------------------------------------------------------

  setIcon: protectedProcedure
    .use(rejectImpersonation(LISTING_REFUSED))
    .meta(listingMediaCliScope)
    .use(enforceAppBlocksAuthorFlag)
    .input(setListingIconSchema)
    .mutation(async ({ ctx, input }) => {
      const { setListingIcon } = await import(
        '~/server/services/blocks/app-listing-assets.service'
      );
      try {
        return await setListingIcon(input, listingEditorUser(ctx));
      } catch (err) {
        throw mapOffsiteError(err);
      }
    }),

  setCover: protectedProcedure
    .use(rejectImpersonation(LISTING_REFUSED))
    .meta(listingMediaCliScope)
    .use(enforceAppBlocksAuthorFlag)
    .input(setListingCoverSchema)
    .mutation(async ({ ctx, input }) => {
      const { setListingCover } = await import(
        '~/server/services/blocks/app-listing-assets.service'
      );
      try {
        return await setListingCover(input, listingEditorUser(ctx));
      } catch (err) {
        throw mapOffsiteError(err);
      }
    }),

  /**
   * Set or clear the civitai.red-only icon / cover override (`setListingRedMedia`): the same
   * owner / revision / moderator rules as `setIcon` / `setCover`.
   *
   * Called by the author's listing media editor (`ListingAssetStep`'s civitai.red section) and by
   * the CLI (`civitai app listing set-icon|set-cover --red`, `clear-red`).
   *
   * Annotated with `listingMediaCliScope` on the basis that set's header states: it is shape 1
   * (`loadOwnedListing`, moderator bypass), the same gate as `setIcon` / `setCover`, and unlike the
   * withdrawn `getAssets` it ADDS something no annotated proc carries — the only write to these
   * two slots. It returns only the slot, the image id the caller sent and a scan flag; it reads
   * no override back, so admitting the token discloses no civitai.red media.
   */
  setRedMedia: protectedProcedure
    .use(rejectImpersonation(LISTING_REFUSED))
    .meta(listingMediaCliScope)
    .use(enforceAppBlocksAuthorFlag)
    .input(setListingRedMediaSchema)
    .mutation(async ({ ctx, input }) => {
      const { setListingRedMedia } = await import(
        '~/server/services/blocks/app-listing-assets.service'
      );
      try {
        return await setListingRedMedia(input, listingEditorUser(ctx));
      } catch (err) {
        throw mapOffsiteError(err);
      }
    }),

  addScreenshot: protectedProcedure
    .use(rejectImpersonation(LISTING_REFUSED))
    .meta(listingMediaCliScope)
    .use(enforceAppBlocksAuthorFlag)
    .input(addListingScreenshotSchema)
    .mutation(async ({ ctx, input }) => {
      const { addListingScreenshot } = await import(
        '~/server/services/blocks/app-listing-assets.service'
      );
      try {
        return await addListingScreenshot(input, listingEditorUser(ctx));
      } catch (err) {
        throw mapOffsiteError(err);
      }
    }),

  reorderScreenshots: protectedProcedure
    .use(rejectImpersonation(LISTING_REFUSED))
    .meta(listingMediaCliScope)
    .use(enforceAppBlocksAuthorFlag)
    .input(reorderListingScreenshotsSchema)
    .mutation(async ({ ctx, input }) => {
      const { reorderListingScreenshots } = await import(
        '~/server/services/blocks/app-listing-assets.service'
      );
      try {
        return await reorderListingScreenshots(input, listingEditorUser(ctx));
      } catch (err) {
        throw mapOffsiteError(err);
      }
    }),

  /**
   * 🔴 Returns `{ id }` = the row that was WRITTEN, which differs from the
   * `screenshotId` passed in when this call minted the shadow revision (the parent row
   * id is re-keyed onto the clone). Treat it as the new id, not an echo. Input schema
   * unchanged — released `civitai` CLI versions calling this under `AppBlocksSubmit`
   * keep working.
   */
  updateScreenshotCaption: protectedProcedure
    .use(rejectImpersonation(LISTING_REFUSED))
    .meta(listingMediaCliScope)
    .use(enforceAppBlocksAuthorFlag)
    .input(updateListingScreenshotCaptionSchema)
    .mutation(async ({ ctx, input }) => {
      const { updateListingScreenshotCaption } = await import(
        '~/server/services/blocks/app-listing-assets.service'
      );
      try {
        return await updateListingScreenshotCaption(input, listingEditorUser(ctx));
      } catch (err) {
        throw mapOffsiteError(err);
      }
    }),

  /**
   * 🔴 Returns `{ removed }` = the row actually DELETED, which differs from the
   * `screenshotId` passed in when this call minted the shadow revision (the clone is
   * deleted, never the live parent's row). Treat it as the new id, not an echo.
   */
  removeScreenshot: protectedProcedure
    .use(rejectImpersonation(LISTING_REFUSED))
    .meta(listingMediaCliScope)
    .use(enforceAppBlocksAuthorFlag)
    .input(removeListingScreenshotSchema)
    .mutation(async ({ ctx, input }) => {
      const { removeListingScreenshot } = await import(
        '~/server/services/blocks/app-listing-assets.service'
      );
      try {
        return await removeListingScreenshot(input, listingEditorUser(ctx));
      } catch (err) {
        throw mapOffsiteError(err);
      }
    }),

  /**
   * Mod-only placeholder backfill for approved listings missing assets.
   * Idempotent + dark + per-row isolated; `dryRun` previews without writing.
   */
  backfillAssets: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(backfillListingAssetsSchema)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError('Listing asset backfill is restricted to civitai team');
      }
      const { backfillListingAssets } = await import(
        '~/server/services/blocks/app-listing-assets.service'
      );
      return backfillListingAssets({ limit: input.limit, dryRun: input.dryRun });
    }),

  // -------------------------------------------------------------------------
  // P3a OFF-SITE SUBMISSION (external-link) — DARK behind `app-blocks-author`.
  //
  // The native publish-request flow for a pure external-link off-site app
  // (design B1: submit creates a DRAFT AppListing + a pending
  // AppListingPublishRequest in one tx). AUTHOR procs (submit/withdraw/
  // my-submissions) are `appDeveloperProcedure` (mods + app-dev-testers); the
  // read-only review-queue lists are `moderatorProcedure`. approve/reject land in
  // PR-b. Nothing renders any UI in this PR.
  // -------------------------------------------------------------------------

  /**
   * AUTHOR: submit an external-app off-site listing (the MERGED external+connect
   * model — every external app links its own OAuth client). REQUIRES the caller's
   * OAuth `connectClientId` (owned, not an App-Block client) + the disclosed
   * requested-scope subset (⊆ the client's `allowedScopes`) + per-scope
   * justifications; `externalUrl` is an OPTIONAL homepage / Visit link. Creates a
   * DRAFT `AppListing` + a `pending` `AppListingPublishRequest` (B1); the author then
   * attaches assets via the (author-gated) asset-CRUD procs above before a mod
   * approves it. Owner-bound to the caller (no user-supplied owner).
   */
  submitExternalListing: appDeveloperProcedure
    .use(rejectImpersonation(LISTING_REFUSED))
    .use(
      rateLimit(
        // A row-creating write reachable by non-mod dev-testers — heavier than
        // the store reads, so a conservative hourly cap throttles draft-spam /
        // slug-squat. The per-user PENDING cap in the service bounds the standing
        // orphan-draft count; this bounds the submit RATE.
        usageLimits('apps.listing-submits')
      )
    )
    .input(submitExternalListingSchema)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user) throw throwAuthorizationError('Not authenticated');
      const { submitExternalListing } = await import(
        '~/server/services/blocks/offsite-listing.service'
      );
      // `isModerator` lets a mod link ANY (non-App-Block) OAuth client on submit —
      // mirroring the mod-only global client search (`oauthClient.searchForModerator`).
      // A non-mod stays restricted to their own clients (default `false`).
      return submitExternalListing({
        input,
        userId: ctx.user.id,
        isModerator: actsAsModerator(ctx),
      });
    }),

  /**
   * AUTHOR: withdraw the caller's OWN pending off-site request (terminal). IDOR +
   * TOCTOU checked in the service; deletes the draft listing (releases the slug).
   * Idempotent. All failure modes map to BAD_REQUEST with the service message
   * (mirrors `blocks.withdrawPublishRequest`).
   */
  withdrawExternalRequest: appDeveloperProcedure
    .use(rejectImpersonation(LISTING_REFUSED))
    .input(withdrawExternalRequestSchema)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user) throw throwAuthorizationError('Not authenticated');
      const { withdrawExternalRequest } = await import(
        '~/server/services/blocks/offsite-listing.service'
      );
      let outcome;
      try {
        ({ outcome } = await withdrawExternalRequest({
          publishRequestId: input.publishRequestId,
          userId: ctx.user.id,
        }));
      } catch (err) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: (err as Error).message,
          cause: err,
        });
      }
      void teardownConnectAgentReviewAfterDecision(input.publishRequestId);
      // 🔴 `outcome` is NOT decoration. `'removed'` means this withdraw closed the review
      // of a formerly-LIVE listing, which leaves it delisted and only a moderator can put
      // it back; `'deleted'` merely discarded a draft. The UI must be able to say which,
      // so it is returned rather than collapsed into `{ ok: true }`.
      return { ok: true, outcome };
    }),

  /**
   * AUTHOR: edit an existing off-site listing WITHOUT withdrawing it (state-aware).
   * draft/pending → in place; approved-trivial (tagline/description/category/
   * contentRating) → in place; approved-material (externalUrl/name) → staged on a
   * shadow-draft revision (`requiresReview:true` + the `shadowId` to edit assets
   * against, then `submitListingRevision`). Owner-bound in the service. Rejected →
   * MUST_RESUBMIT. `removed` is SPLIT: a moderator takedown → FORBIDDEN, an OWNER
   * self-unpublish → trivial fields edit in place and a MATERIAL field →
   * MATERIAL_CHANGE_BLOCKED. Typed failures map via `mapOffsiteError`.
   *
   * ## CLI-reachable (`listingMediaCliScope`) — a WRITE, so the three checks stated
   *
   * `civitai app doctor` reports `empty-description` / `empty-tagline` / `empty-category`;
   * this is the only proc that can FIX them, so leaving it un-annotated would ship a
   * read-only diagnosis of problems the CLI cannot act on.
   *
   *   (a) AUTHORITY IS INDEPENDENT OF TOKEN SCOPE. `loadOwnedEditableListing` →
   *       `resolveListingRole` → `resolveListingAccess` admits the listing's OWNER or an
   *       ACCEPTED collaborator, and NOTHING else — there is not even a moderator
   *       override on this path. The meta changes which CREDENTIAL may speak for that
   *       caller, never who the caller may act for.
   *   (b) IT CANNOT MUTATE ANYTHING A MODERATOR OWNS. Every write funnels through
   *       `buildListingPatchData`, whose entire output surface is author-owned scalars
   *       (externalUrl / sourceRepoUrl / name / tagline / description / category /
   *       contentRating / the derived connect-scope snapshot). No `status`, no
   *       moderation event, no publish-request row. A `rejected` listing is steered to
   *       resubmit; a `removed` one is refused (FORBIDDEN) when a MODERATOR took it down.
   *   (c) IT CANNOT PUT AN UNREVIEWED MATERIAL VALUE ON THE STORE, IN EITHER OF THE TWO
   *       STATES THAT LOOK EDITABLE. This is the claim that actually carries the scope
   *       annotation, so it is stated by mechanism rather than by status:
   *         - `approved` + MATERIAL → staged onto a shadow via `beginListingRevision`;
   *           the live parent is untouched until a moderator approves the revision. Only
   *           trivial edits touch an approved row in place.
   *         - `removed` + last status-changing event `owner-unpublish` (the owner's own
   *           repair state, which this proc now admits) + MATERIAL →
   *           MATERIAL_CHANGE_BLOCKED, refused. It is NOT applied and NOT staged. This
   *           refusal is what stops the owner-driven loop `approved` →
   *           `unpublishOwnListing` → patch `externalUrl`/`contentRating` in place →
   *           `republishOwnListing` → `approved`, which would otherwise swap the store's
   *           destination or lower its content rating after approval. Neither republish
   *           gate is a content review (one checks image scans, the other that an https
   *           href exists), so the refusal — not the republish path — is the guarantee.
   *         - A shadow passed here is REFUSED (`revisionOfId != null` →
   *           INVALID_REVISION) — shadows are `updateRevisionDraft`'s job.
   *       Net: the ONLY route from a token to a changed material value on a live store
   *       page still runs through moderator re-approval.
   *
   * 🔴 The scope-disclosure keys (`requestedScopes`/`scopeJustifications`) are reachable
   * through this patch, but they are SERVER-DERIVED: `deriveScopePatch` re-resolves the
   * linked OAuth client's `allowedScopes` ceiling and `assertConnectScopesValid` re-checks
   * the subset + justifications, so a token cannot request a scope its client does not
   * already allow. A scope change is MATERIAL, so it follows (c): on `approved` it routes
   * to a shadow, on an owner-unpublished `removed` it is refused.
   */
  updateListing: appDeveloperProcedure
    .use(rejectImpersonation(LISTING_REFUSED, 'updateListing'))
    .meta(listingMediaCliScope)
    .use(rateLimit(usageLimits('apps.listing-edits')))
    .input(updateListingSchema)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user) throw throwAuthorizationError('Not authenticated');
      // FORK OPT-IN — turning it ON is behind the `app-blocks-fork` rollout flag (fail-closed),
      // CLI token included. Turning it OFF never is: an author who opted in while the flag was on
      // must still be able to withdraw consent after a rollback. Evaluated only when the patch
      // turns it on, so no other edit pays for a flag eval. Ownership is still the service's gate
      // (`loadOwnedEditableListing`: owner or accepted collaborator).
      if (input.patch.forkable === true) {
        const { isAppBlocksForkEnabled } = await import('~/server/services/app-blocks-flag');
        if (!(await isAppBlocksForkEnabled({ user: ctx.user }))) {
          throw new TRPCError({ code: 'FORBIDDEN', message: FORK_SETTING_DISABLED_MESSAGE });
        }
      }
      const { updateListing } = await import('~/server/services/blocks/offsite-listing.service');
      try {
        return await updateListing({
          listingId: input.listingId,
          patch: input.patch,
          userId: ctx.user.id,
          // Mirror the mod-only client search: a mod editing a listing that links a
          // foreign OAuth client isn't blocked by the owner re-assertion.
          isModerator: actsAsModerator(ctx),
        });
      } catch (err) {
        throw mapOffsiteError(err);
      }
    }),

  /**
   * AUTHOR: owner-gated prefill read for the dual-mode edit wizard
   * (`/apps/submit?edit=<listingId>`). Returns the listing's scalars + current
   * assets (edge-resolved) + status + hasPendingRevision, resolving an approved
   * parent's in-progress shadow so a resumed revision prefills its edited state.
   * Owner-bound in the service (NOT_OWNED→FORBIDDEN, NOT_FOUND, rejected→
   * MUST_RESUBMIT/BAD_REQUEST). `removed` is SPLIT on the last status-changing moderation
   * event: a moderator takedown → FORBIDDEN, the owner's own `owner-unpublish` → the
   * prefill resolves (the listing is in the owner's repair state). It agrees with
   * `updateListing`'s gate by construction — both read the same predicate — so this read
   * never hands back an editor the write path then refuses. Note the prefill is still
   * WIDER than what the write accepts: a material field prefills but cannot be SAVED while
   * unpublished (MATERIAL_CHANGE_BLOCKED), which is deliberate — the author has to be able
   * to SEE the current value of a field they may not change. Typed failures via
   * `mapOffsiteError`.
   */
  getMyListingForEdit: appDeveloperProcedure
    .meta(listingMediaCliScope)
    .input(getMyListingForEditSchema)
    .query(async ({ ctx, input }) => {
      if (!ctx.user) throw throwAuthorizationError('Not authenticated');
      const { getMyListingForEdit } = await import(
        '~/server/services/blocks/offsite-listing.service'
      );
      try {
        return await getMyListingForEdit({
          listingId: input.listingId,
          userId: ctx.user.id,
          isModerator: actsAsModerator(ctx),
          readOnly: input.readOnly,
        });
      } catch (err) {
        throw mapOffsiteError(err);
      }
    }),

  /**
   * AUTHOR: write a scalar patch to an owned DRAFT shadow revision (the approved
   * edit flow's "direct once shadow exists" scalar write, symmetric with the asset
   * procs that already mutate an owned shadow). Owner-bound in the service; asserts
   * the target is a draft shadow so it can never edit a live top-level listing.
   * Typed failures map via `mapOffsiteError`.
   *
   * ## CLI-reachable (`listingMediaCliScope`) — same three checks as `updateListing`
   *
   * The CLI's asset procs (`setIcon`/`setCover`/`addScreenshot`) already take a shadow id
   * and are already annotated; without this one the SCALAR half of a shadow edit stays
   * 403 for the same token, so `civitai app doctor --fix` could repair an approved app's
   * media but not its tagline.
   *
   *   (a) Same `loadOwnedEditableListing` owner/seat gate (plus a session-backed moderator).
   *   (b) Same `buildListingPatchData` write surface — author-owned scalars only.
   *   (c) Strictly TIGHTER on the revision model than `updateListing`: it REFUSES a
   *       top-level listing (`revisionOfId == null` → INVALID_REVISION) and refuses a
   *       shadow that is not still `draft`, so it can only ever write a not-yet-submitted
   *       revision draft the caller owns. It cannot touch a live parent at all.
   */
  updateRevisionDraft: appDeveloperProcedure
    .use(rejectImpersonation(LISTING_REFUSED, 'updateRevisionDraft'))
    .meta(listingMediaCliScope)
    .use(rateLimit(usageLimits('apps.listing-edits')))
    .input(updateRevisionDraftSchema)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user) throw throwAuthorizationError('Not authenticated');
      const { updateRevisionDraft } = await import(
        '~/server/services/blocks/offsite-listing.service'
      );
      try {
        return await updateRevisionDraft({
          shadowId: input.shadowId,
          patch: input.patch,
          userId: ctx.user.id,
          // Mirror the mod-only client search (same rationale as `updateListing`).
          isModerator: actsAsModerator(ctx),
        });
      } catch (err) {
        throw mapOffsiteError(err);
      }
    }),

  /**
   * OWNER: resolve the caller's OWN listing by its backing `appBlockId` OR by its public
   * `slug` — the entry read for the owner-facing on-site listing-media page
   * (`/apps/<appBlockId>/listing`) and for non-web clients that only hold a slug.
   * `appBlockId` takes PRECEDENCE: the slug arm runs only when it missed or was absent,
   * and it resolves any TOP-LEVEL listing (either kind, any status) — civitai/civitai#3984.
   * Returns the `AppListing.id` the page passes to `beginListingRevision` + the asset
   * procs, plus the listing status / content rating / whether a revision is already
   * under review, AND the EDITABLE target's current assets (`assets` + `shadowId`) so
   * the media editor can prefill the icon/cover/screenshots it is about to edit and
   * evaluate its publish floor. Owner-bound in the service (the assets are the
   * CALLER'S OWN listing only — nothing here is exposed to a public listing DTO);
   * typed failures map via `mapOffsiteError` (NOT_OWNED→FORBIDDEN, NOT_FOUND when no
   * listing row exists for the app).
   *
   * Rate-limited because the SLUG arm resolves any top-level listing and its two
   * outcomes are distinguishable (NOT_OWNED→FORBIDDEN vs NOT_FOUND), i.e. it answers
   * "does this slug exist?" for rows the public catalogue never shows — civitai#4003.
   * Bounding is defence-in-depth, not closure: `submitExternalListing`'s
   * `slugTakenError` is the same oracle at 10/hour. See the enforcement matrix in
   * `app-listings.router.getMyListingForApp.rate-limit.test.ts` — both numbers are
   * pinned there, so change them together.
   */
  getMyListingForApp: appDeveloperProcedure
    .meta(listingMediaCliScope)
    .use(
      rateLimit(
        // A READ limit, shaped like this router's other reads (`getAppDetail`,
        // `listAvailable`, `listReviews` are all 60/60) rather than like the hourly
        // write caps — it must not interrupt authoring. The media editor invalidates
        // this query after EVERY asset mutation, and the heaviest legitimate burst
        // (a screenshot batch + icon + cover + reorders) is well under a refetch a
        // second; the CLI calls it once per `app listing`. 60/60 clears both with
        // room, while turning an unbounded enumeration into a metered one.
        usageLimits('apps.listing-lookups')
      )
    )
    .input(getMyListingForAppSchema)
    .query(async ({ ctx, input }) => {
      if (!ctx.user) throw throwAuthorizationError('Not authenticated');
      const { getMyListingForApp } = await import(
        '~/server/services/blocks/offsite-listing.service'
      );
      try {
        return await getMyListingForApp({
          appBlockId: input.appBlockId,
          slug: input.slug,
          userId: ctx.user.id,
          isModerator: actsAsModerator(ctx),
        });
      } catch (err) {
        throw mapOffsiteError(err);
      }
    }),

  /**
   * APP ASSISTANT: the caller's own store listing for the app open in App Assistant, as its
   * listing checklist, `show_listing` card and Submit for review gate judge it
   * (`readAssistantListing`). With `ensure`, the app's pre-approval DRAFT listing is made first when
   * it has none: only for a key that is one of the caller's own App Assistant apps, never while
   * impersonating, and within the draft limit and expiry of `draft-listing-reservation.ts` (an
   * expired request-less draft of another user may be superseded). A MUTATION because of those
   * writes. Answers the listing; `{ refused }` when no draft can be made (`name_taken`,
   * `name_reserved`, `own_listing`, `draft_limit`); `{ unlisted: 'approved' }` for an approved app
   * of theirs with no listing row; or `null` (no listing of theirs, none asked for, or a key that
   * is not one of their apps). Rate-limited as `getMyListingForApp`, the read it stands beside.
   */
  getMyAssistantListing: appDeveloperProcedure
    .meta({ blockApiKeys: true })
    .use(rateLimit(usageLimits('apps.listing-lookups')))
    .input(assistantListingReadSchema)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user) throw throwAuthorizationError('Not authenticated');
      const { assistantListingAccess, readAssistantListing } = await import(
        '~/server/services/app-assistant/assistant-listing.service'
      );
      const impersonatedBy = ctx.impersonatedBy ?? null;
      return readAssistantListing({
        userId: ctx.user.id,
        app: input.app,
        ensure: input.ensure,
        impersonating: impersonatedBy !== null,
        manifest: input.manifest,
        access: assistantListingAccess({ userId: ctx.user.id, app: input.app, impersonatedBy }),
      });
    }),

  /**
   * AUTHOR: open (or re-open) a shadow-draft revision of an APPROVED listing so its
   * MATERIAL fields / assets can be edited while the current version stays live.
   * Idempotent (re-opening returns the existing shadow). Returns the shadow id;
   * the author then edits its assets via `setIcon`/`setCover`/`addScreenshot`
   * (passing the shadow id) and calls `submitListingRevision`.
   */
  beginListingRevision: appDeveloperProcedure
    .use(rejectImpersonation(LISTING_REFUSED, 'beginListingRevision'))
    .meta(listingMediaCliScope)
    .input(beginListingRevisionSchema)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user) throw throwAuthorizationError('Not authenticated');
      const { beginListingRevision } = await import(
        '~/server/services/blocks/offsite-listing.service'
      );
      try {
        return await beginListingRevision({
          listingId: input.listingId,
          userId: ctx.user.id,
          isModerator: actsAsModerator(ctx),
        });
      } catch (err) {
        throw mapOffsiteError(err);
      }
    }),

  /**
   * AUTHOR: submit a prepared shadow-draft revision for mod re-approval. Asserts
   * the shadow is a draft revision, asset-complete + URL-valid, then creates a
   * pending publish request pointing at the shadow but carrying the PUBLIC PARENT
   * slug. Guards a second concurrent pending revision. Typed failures map via
   * `mapOffsiteError`.
   */
  submitListingRevision: appDeveloperProcedure
    .use(rejectImpersonation(LISTING_REFUSED, 'submitListingRevision'))
    .meta(listingMediaCliScope)
    .use(rateLimit(usageLimits('apps.listing-revision-submits')))
    .input(submitListingRevisionSchema)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user) throw throwAuthorizationError('Not authenticated');
      const { submitListingRevision } = await import(
        '~/server/services/blocks/offsite-listing.service'
      );
      try {
        return await submitListingRevision({
          shadowId: input.shadowId,
          userId: ctx.user.id,
          isModerator: actsAsModerator(ctx),
          changelog: input.changelog,
        });
      } catch (err) {
        throw mapOffsiteError(err);
      }
    }),

  /**
   * AUTHOR: persist a CF-uploaded image → `Image` row, returning its numeric id
   * for the submit form's asset step (which then attaches it to the draft listing
   * via `setIcon`/`setCover`/`addScreenshot`). Author-gated (mods + app-dev-testers)
   * + rate-limited; the row is owned by the caller and the attach proc's owner +
   * per-kind-image validation still bounds where/whether it can be used.
   */
  persistAssetImage: appDeveloperProcedure
    .use(rejectImpersonation(LISTING_REFUSED))
    .meta(listingMediaCliScope)
    .use(rateLimit(usageLimits('apps.image-uploads')))
    .input(persistListingAssetImageSchema)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user) throw throwAuthorizationError('Not authenticated');
      const { persistListingAssetImage } = await import(
        '~/server/services/blocks/offsite-listing.service'
      );
      return persistListingAssetImage({ input, userId: ctx.user.id });
    }),

  /**
   * AUTHOR: SSRF-safe metadata auto-pull for the submit form. Given an external
   * listing URL, server-side fetches the target page (hardened `safeFetch`:
   * https-only + DNS-resolved-public + manual-redirect-revalidate + timeout + size
   * cap + text/html allowlist) and returns SUGGESTIONS (name / tagline + cover/icon
   * image URLs). Nothing is persisted — the author accepts or overrides. Never
   * throws on "nothing found" (returns empty fields); SSRF/timeout/size failures
   * map to a friendly BAD_REQUEST with no internal detail leaked. Rate-limited
   * (~30/hr) — it triggers an outbound fetch per call.
   */
  fetchListingMetaFromUrl: appDeveloperProcedure
    .use(rateLimit(usageLimits('apps.listing-previews')))
    .input(fetchListingMetaSchema)
    .query(async ({ input }) => {
      const { fetchListingMeta } = await import('~/server/services/blocks/listing-meta.service');
      return fetchListingMeta(input);
    }),

  /**
   * AUTHOR: ingest an ACCEPTED suggested image URL into a scannable `Image` row.
   * The remote URL is attacker-influenced + cross-origin, so the SERVER pulls the
   * bytes (SSRF-safe) → uploads to CF → `createImage` through the STANDARD scan
   * pipeline (default ingestion, NO skipIngestion / NO scan bypass) and returns the
   * numeric `imageId`. The client then attaches it via `setIcon`/`setCover` (which
   * enforce `ingestion === Scanned` + per-kind validation), polling until Scanned —
   * exactly like an author-uploaded asset. Rate-limited (~30/hr, outbound fetch +
   * CF upload per call). Ownership is bound to the caller.
   */
  ingestAssetFromUrl: appDeveloperProcedure
    .use(rejectImpersonation(LISTING_REFUSED))
    .use(rateLimit(usageLimits('apps.image-imports')))
    .input(ingestListingAssetFromUrlSchema)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user) throw throwAuthorizationError('Not authenticated');
      const { ingestListingAssetFromUrl } = await import(
        '~/server/services/blocks/listing-meta.service'
      );
      return ingestListingAssetFromUrl({ input, userId: ctx.user.id });
    }),

  /**
   * AUTHOR: ingest an ACCEPTED inline `data:image/...` icon (a favicon declared as a
   * data URI — the https-only URL path drops these) into a scannable `Image` row.
   * The bytes come from the data URI itself (no outbound fetch); the server decodes,
   * REJECTS any non-image MIME, caps the decoded size, and RASTERIZES to PNG (raw SVG
   * is never stored/served — XSS vector) before running the STANDARD scan pipeline.
   * Returns the numeric `imageId` the client then attaches via `setIcon`. Same auth +
   * rate-limit shape as the URL accept.
   */
  ingestAssetFromDataUri: appDeveloperProcedure
    .use(rejectImpersonation(LISTING_REFUSED))
    .meta(listingMediaCliScope)
    .use(rateLimit(usageLimits('apps.image-imports')))
    .input(ingestListingAssetFromDataUriSchema)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user) throw throwAuthorizationError('Not authenticated');
      const { ingestListingAssetFromDataUri } = await import(
        '~/server/services/blocks/listing-meta.service'
      );
      return ingestListingAssetFromDataUri({ input, userId: ctx.user.id });
    }),

  getDeveloperTermsStatus: appDeveloperProcedure.query(async ({ ctx }) => {
    const { getAppDeveloperTermsStatus } = await import(
      '~/server/services/blocks/app-developer-terms.service'
    );
    return getAppDeveloperTermsStatus(ctx.user.id);
  }),

  getDeveloperRateCard: appDeveloperProcedure.query(async ({ ctx }) => {
    if (!ctx.features?.appDeveloperRateCard) throw new TRPCError({ code: 'NOT_FOUND' });
    const { getDeveloperRateCard } = await import(
      '~/server/services/blocks/app-developer-terms.service'
    );
    return getDeveloperRateCard();
  }),

  acceptDeveloperTerms: appDeveloperProcedure
    .use(rejectImpersonation(TERMS_REFUSED))
    .input(z.object({ version: z.string().min(1).max(32) }))
    .mutation(async ({ ctx, input }) => {
      if (input.version !== APP_DEVELOPER_TERMS_VERSION) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'The App Developer Terms changed. Reload the page and accept the new version.',
        });
      }
      const { acceptAppDeveloperTerms } = await import(
        '~/server/services/blocks/app-developer-terms.service'
      );
      return acceptAppDeveloperTerms({ userId: ctx.user.id, version: input.version });
    }),

  /** AUTHOR: the caller's OWN off-site submissions (my-submissions page, PR-c). */
  listMySubmissions: appDeveloperProcedure
    .input(listMySubmissionsSchema)
    .query(async ({ ctx, input }) => {
      if (!ctx.user) return { items: [], nextCursor: null };
      const { listMySubmissions } = await import(
        '~/server/services/blocks/offsite-listing.service'
      );
      return listMySubmissions({ userId: ctx.user.id, limit: input.limit, cursor: input.cursor });
    }),

  /**
   * AUTHOR: every APP LISTING the caller owns or holds an ACCEPTED editor seat on.
   *
   * 🔴 NOT a variant of `listMySubmissions`, and the two must not be conflated. That one
   * is scoped to a publish request's `submittedByUserId` — "what did I submit" — so a
   * listing acquired by ownership TRANSFER or by a moderator `claimListing` is invisible
   * there to the person who now owns it, and a COLLABORATOR (who submitted nothing) sees
   * nothing at all. This is the ownership-and-seats read the authoring entry points need.
   *
   * Each row carries its `role` and its KIND-DERIVED `capabilities`, so the client
   * renders only surfaces that will not 403.
   *
   * `appDeveloperProcedure` = the App Blocks author FLAG (`protectedProcedure.use(
   * hasAppBlocksAuthor)`), NOT an ownership check — which is what makes it correct for a
   * seat-only caller who owns nothing. Same gate the collaborator router composes.
   *
   * CLI-reachable (`listingMediaCliScope`): THE read behind `civitai app doctor`. It is
   * the only surface carrying `problems[]` (the listing-problems advisory) plus
   * `lastModerationAction`, so without the meta the CLI's OAuth token 403s on the one
   * proc that can tell an author what is wrong with their listing. The set it returns is
   * resolved from ownership ∪ accepted seats in the service; the meta admits a credential,
   * it does not widen that set.
   */
  listMine: appDeveloperProcedure.meta(listingMediaCliScope).query(async ({ ctx }) => {
    if (!ctx.user) return [];
    const { listMyAppListings } = await import('~/server/services/blocks/app-access.service');
    const rows = await listMyAppListings({ userId: ctx.user.id });
    // ARTIFACT DIGEST (flag `app-blocks-artifact-digest`): each on-site app's approved and served
    // output digest, for the /apps/build table. Rows are unchanged when it is off or none exist.
    const { withAppArtifactDigests } = await import(
      '~/server/services/blocks/artifact-digest.service'
    );
    return withAppArtifactDigests(rows);
  }),

  /**
   * OWNER: each of the caller's on-platform apps' document-store usage (production namespace)
   * against the per-app limits — the card on the `/apps/build` workbench. Owned apps only;
   * a collaborator seat does not reach it (see the service header). `{ status: 'disabled' }`
   * when document storage is off, so the client never shows a zero it did not measure.
   */
  getMyDocStoreUsage: appDeveloperProcedure.query(async ({ ctx }) => {
    if (!ctx.user) throw throwAuthorizationError('Not authenticated');
    const { getMyDocStoreUsage } = await import(
      '~/server/services/apps/doc-store-owner-usage.service'
    );
    return getMyDocStoreUsage(ctx.user.id);
  }),

  /**
   * AUTHOR: the authoring context for ONE listing — the read behind the canonical
   * `/apps/listing/<appListingId>/edit` page.
   *
   * Refuses (FORBIDDEN) a caller with no role rather than returning a role-less row, so
   * the page can never render a tab set for someone every child query would refuse. A
   * SHADOW revision id resolves to its PARENT.
   */
  getAuthoringContext: appDeveloperProcedure
    .input(appListingAuthoringContextSchema)
    .query(async ({ ctx, input }) => {
      if (!ctx.user) throw throwAuthorizationError('Not authenticated');
      const { getAppListingAuthoringContext } = await import(
        '~/server/services/blocks/app-access.service'
      );
      return getAppListingAuthoringContext({
        appListingId: input.appListingId,
        userId: ctx.user.id,
        isModerator: actsAsModerator(ctx),
      });
    }),

  /**
   * OWNER (or moderator): whether the on-site app's source is published as its source view and
   * linked as its Source, for the listing editor's Source panel (`app-source-publish.service`).
   */
  getSourcePublishState: protectedProcedure
    .use(enforceAppBlocksAuthorFlag)
    .input(appListingAuthoringContextSchema)
    .query(async ({ ctx, input }) => {
      const { getAppSourcePublishState } = await import(
        '~/server/services/blocks/app-source-publish.service'
      );
      return getAppSourcePublishState({
        appListingId: input.appListingId,
        actor: { ...ctx.user!, isModerator: actsAsModerator(ctx) },
      });
    }),

  /**
   * Publish the on-site app's source as a read-only source view linked as the listing's Source
   * (the OWNER only, after a secret scan of its files), or unpublish it (the owner or a
   * moderator). Pressed by the user on the listing editor or on App Assistant's confirm card; never
   * called by the assistant itself.
   */
  setSourcePublic: protectedProcedure
    .use(rejectImpersonation(LISTING_REFUSED))
    .use(enforceAppBlocksAuthorFlag)
    // Each refused publish reads every file from the git host again: the listing-change bucket
    // (publishes and unpublishes per hour) bounds that per user.
    .use(rateLimit(usageLimits('apps.listing-changes')))
    .input(setAppSourcePublicSchema)
    .mutation(async ({ ctx, input }) => {
      const { publishAppSource, unpublishAppSource } = await import(
        '~/server/services/blocks/app-source-publish.service'
      );
      const args = {
        appListingId: input.appListingId,
        actor: { ...ctx.user!, isModerator: actsAsModerator(ctx) },
      };
      return input.public
        ? publishAppSource(args)
        : unpublishAppSource({ ...args, reason: input.reason ?? null });
    }),

  /** MODERATOR: lift a source takedown, so the app's owner may publish its source again. */
  liftSourceTakedown: protectedProcedure
    .use(rejectImpersonation(ACTION_UNAVAILABLE_WHILE_IMPERSONATING))
    .use(enforceAppBlocksAuthorFlag)
    .input(appListingAuthoringContextSchema)
    .mutation(async ({ ctx, input }) => {
      const { liftSourceTakedown } = await import(
        '~/server/services/blocks/app-source-publish.service'
      );
      return liftSourceTakedown({
        appListingId: input.appListingId,
        actor: { ...ctx.user!, isModerator: actsAsModerator(ctx) },
      });
    }),

  /**
   * PUBLIC: the published source view of an app (`/apps/source/<slug>`): its file tree and, with
   * `path`, one file. Readable exactly where the app's store detail is (the same gates,
   * `resolveStoreVisibleListingRef`); an app with no published source answers NOT_FOUND.
   */
  getPublishedSource: publicProcedure
    .use(enforceAppListingsReadFlag)
    .use(rateLimit(usageLimits('apps.marketplace-reads')))
    .input(getPublishedSourceSchema)
    .query(async ({ ctx, input }) => {
      const { getPublishedSourceView } = await import(
        '~/server/services/blocks/app-source-view.service'
      );
      return getPublishedSourceView({
        slug: input.slug,
        path: input.path,
        gate: (slug) => storeVisibleListingRef(ctx, slug),
      });
    }),

  /**
   * PUBLIC: an app's "What's new" — its live version's release notes and earlier approved
   * versions' — under the store detail's own gates. `null` while `app-release-notes` is off.
   */
  getReleaseNotes: publicProcedure
    .use(enforceAppListingsReadFlag)
    .use(rateLimit(usageLimits('apps.marketplace-reads')))
    .input(getPublicReleaseNotesSchema)
    .query(async ({ ctx, input }) => {
      const [{ dbRead }, { getPublicReleaseNotes, releaseNotesEnabled }] = await Promise.all([
        import('~/server/db/client'),
        import('~/server/services/blocks/app-release-notes.service'),
      ]);
      // Flag first, so a store page view costs no listing read while the feature is off.
      if (!(await releaseNotesEnabled())) return null;
      const ref = await storeVisibleListingRef(ctx, input.slug);
      if (!ref) return null;
      return getPublicReleaseNotes(dbRead, ref.id, { flagOn: async () => true });
    }),

  /** PUBLIC: a one-minute download link for the zip of an app's published source. */
  getPublishedSourceDownload: publicProcedure
    .use(enforceAppListingsReadFlag)
    .use(rateLimit(usageLimits('apps.source-downloads')))
    .input(getPublishedSourceSchema.pick({ slug: true }))
    .mutation(async ({ ctx, input }) => {
      const { createSourceZipTicket } = await import(
        '~/server/services/blocks/app-source-view.service'
      );
      return createSourceZipTicket({
        slug: input.slug,
        gate: (slug) => storeVisibleListingRef(ctx, slug),
      });
    }),

  /**
   * AUTHOR: ONE listing's full publish history — the LAZY, per-row read behind the merged
   * `/apps/mine` table's expandable rows.
   *
   * 🔴 PER-LISTING AND FETCHED ON EXPAND, deliberately. The page it replaced issued TWO
   * unbounded per-user queries on mount (`blocks.listMyPublishRequests`, which fans out to
   * four more queries, plus `appListings.listMySubmissions`) to render history nobody had
   * asked to see. Here the table renders from `listMine` alone and this proc runs only for
   * the row the caller actually opened.
   *
   * 🔴 NOT gated on the marketplace `appBlocks` flag — `appDeveloperProcedure`
   * (`app-blocks-author`) only, matching the merged page's own SSR gate. `appBlocks` is
   * store VISIBILITY; requiring it would blank an author's own history whenever store
   * access is narrowed. (`blocks.listMyPublishRequests` carries `enforceAppBlocksFlag`,
   * which is why it is not the read used here.)
   *
   * The union-of-two-tables reasoning lives in the service's module header — read it before
   * changing either query.
   */
  listingHistory: appDeveloperProcedure
    // Same `{ appListingId }` shape and bounds as `getAuthoringContext`; a second identical
    // schema would just be a second thing to keep in step.
    .input(appListingAuthoringContextSchema)
    .query(async ({ ctx, input }) => {
      if (!ctx.user) throw throwAuthorizationError('Not authenticated');
      const { listListingHistory } = await import(
        '~/server/services/blocks/app-listing-history.service'
      );
      return listListingHistory({
        appListingId: input.appListingId,
        userId: ctx.user.id,
        isModerator: actsAsModerator(ctx),
      });
    }),

  /**
   * AUTHOR: the caller's own submissions whose LISTING NO LONGER EXISTS.
   *
   * 🔴 THE ONE DELIBERATELY SUBMITTER-SCOPED READ ON THIS PAGE, and the exception proves
   * the rule. Every other read here is ownership∪seat because an app exists to key on; a
   * first version whose pre-approval DRAFT listing was DELETED leaves no app row, so
   * `submitted_by_user_id` is the only identity the surviving record carries. Without this
   * proc that population is unreachable from anywhere in the product.
   *
   * 🔴 A REJECT NO LONGER PUTS A SUBMISSION HERE (clawgate #302). `rejectRequest` keeps the
   * draft, so a newly rejected first version has a listing the caller owns and renders on the
   * APP-KEYED table instead, via `blockRequestWhereForListing`'s null-FK slug branch — the
   * de-dup in `listMyOrphanedSubmissions` excludes it from this read on purpose. The
   * population that still lands here: first versions the developer WITHDREW (which does
   * delete the draft), anything a mod `purgeListing`d, and the rows rejected before that
   * change. The "your app was rejected" notification points at `OWNER_SUBMISSIONS_URL`
   * (`/apps/build`, state C), which renders both surfaces, so it is correct either way.
   *
   * ⚠️ Two clauses here were stale until the `/apps/build` consolidation corrected them, and
   * they were wrong in DIFFERENT directions: the destination said `/apps/mine`, a route that
   * no longer exists (it 301s), and the gate said `appBlocksAuthor`-only, which was true of
   * `/apps/mine` and is NOT true of the page that replaced it. THIS PROCEDURE still carries
   * the `appBlocksAuthor`-only gate (`appDeveloperProcedure`) — the page does not. They are
   * no longer "the same gate", so do not re-derive one from the other.
   *
   * The page's gate is `canAccessAppsBuild` = `hasAppsStoreAccess(features) &&
   * (isAppDeveloper(user, …) || appBlocksGetStarted)` — strictly narrower than this
   * procedure's. A caller this procedure serves can therefore be refused by the page that
   * displays its rows; that cohort is empty today only because `app-blocks-author` and
   * `app-listings` roll out to the same two Flipt segments, which nothing here enforces
   * (see `app-listing.notifications.ts` for the measurement and what would break it).
   */
  listMyOrphanedSubmissions: appDeveloperProcedure.query(async ({ ctx }) => {
    if (!ctx.user) return [];
    const { listMyOrphanedSubmissions } = await import(
      '~/server/services/blocks/app-listing-history.service'
    );
    return listMyOrphanedSubmissions({ userId: ctx.user.id });
  }),

  /** MOD: pending off-site review queue (read-only in PR-a; approve/reject in PR-b). */
  listPendingRequests: moderatorProcedure
    .input(listOffsiteRequestsSchema)
    .query(async ({ input }) => {
      const { listPendingOffsiteRequests } = await import(
        '~/server/services/blocks/offsite-listing.service'
      );
      return listPendingOffsiteRequests(input);
    }),

  /** MOD: a pending or decided version's release notes, both texts, for the review screens. */
  getReleaseNotesForReview: moderatorProcedure
    .input(releaseNotesRequestSchema)
    .query(async ({ input }) => {
      const [{ dbRead }, notesService] = await Promise.all([
        import('~/server/db/client'),
        import('~/server/services/blocks/app-release-notes.service'),
      ]);
      const [notes, storeEnabled] = await Promise.all([
        notesService.getReleaseNotesForReview(dbRead, input.publishRequestId),
        notesService.releaseNotesEnabled(),
      ]);
      // `storeEnabled`: whether the store shows notes at all yet (the card's wording).
      // `generating`: generated notes may still land, so the card polls (none generate while off).
      const generating =
        storeEnabled &&
        (await notesService.releaseNotesStillGenerating(dbRead, notes).catch(() => false));
      return { ...notes, storeEnabled, generating };
    }),

  /**
   * MOD: correct either release-notes text before approving (pending versions only). Recorded
   * on the row (who, when) and as a `moderator-edit` moderation event with the before and after.
   */
  updateReleaseNotes: moderatorProcedure
    .input(updateReleaseNotesSchema)
    .mutation(async ({ ctx, input }) => {
      const [{ dbWrite }, { editReleaseNotes, ReleaseNotesEditError }] = await Promise.all([
        import('~/server/db/client'),
        import('~/server/services/blocks/app-release-notes.service'),
      ]);
      try {
        return await editReleaseNotes(dbWrite, {
          publishRequestId: input.publishRequestId,
          developerNotes: input.developerNotes,
          generatedNotes: input.generatedNotes,
          actorUserId: ctx.user.id,
        });
      } catch (err) {
        if (err instanceof ReleaseNotesEditError) {
          if (err.code === 'NOT_FOUND') throw throwNotFoundError(err.message);
          throw new TRPCError({ code: 'BAD_REQUEST', message: err.message, cause: err });
        }
        throw err;
      }
    }),

  /** MOD: approved off-site request history. */
  listApprovedRequests: moderatorProcedure
    .input(listOffsiteRequestsSchema)
    .query(async ({ input }) => {
      const { listApprovedOffsiteRequests } = await import(
        '~/server/services/blocks/offsite-listing.service'
      );
      return listApprovedOffsiteRequests(input);
    }),

  /** MOD: rejected off-site request history. */
  listRejectedRequests: moderatorProcedure
    .input(listOffsiteRequestsSchema)
    .query(async ({ input }) => {
      const { listRejectedOffsiteRequests } = await import(
        '~/server/services/blocks/offsite-listing.service'
      );
      return listRejectedOffsiteRequests(input);
    }),

  /**
   * MOD: approve a pending off-site request (PR-b). Loads the request + its draft
   * listing, enforces `assertListingMeetsFloor` (approve FAILS unless icon+cover;
   * screenshots are OPTIONAL — partial-media relaxation) + re-validates the stored externalUrl,
   * then flips the listing draft→approved + the request→approved (status-guarded)
   * and supersedes sibling pendings. v1 ALLOWS mod self-approve (reviewer ==
   * submitter — trusted, enables single-mod dogfood; a reviewer≠submitter
   * restriction is deferred to GA/P3b). Failure modes are mapped by
   * `mapOffsiteError`: typed NOT_FOUND→NOT_FOUND, NOT_PENDING/assets-incomplete/
   * bad-URL→BAD_REQUEST, and any unexpected infra error→INTERNAL_SERVER_ERROR
   * (generic message, no raw leak).
   */
  approveExternalRequest: moderatorProcedure
    .input(approveExternalRequestSchema)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError(
          'Approving standalone listings is restricted to civitai team'
        );
      }
      const { approveExternalRequest } = await import(
        '~/server/services/blocks/offsite-listing.service'
      );
      let approved;
      try {
        approved = await approveExternalRequest({
          publishRequestId: input.publishRequestId,
          reviewerUserId: ctx.user.id,
          approvalNotes: input.approvalNotes,
          contentRating: input.contentRating,
          mediaSplit: input.mediaSplit,
          holdOverrideReason: input.holdOverrideReason,
          holdOverrideIds: input.holdOverrideIds,
        });
      } catch (err) {
        throw mapOffsiteError(err);
      }
      void teardownConnectAgentReviewAfterDecision(input.publishRequestId);
      return approved;
    }),

  /**
   * MOD: reject a pending off-site request (PR-b). Requires `rejectionReason`
   * ≥`OFFSITE_REJECTION_REASON_MIN` (the shared `OFFSITE_MOD_REASON_MIN`, 3)
   * chars; in ONE tx flips the request→rejected + sets `reviewedBy*` and DELETES
   * the draft listing (status-guarded — releases the slug, never removes an
   * approved listing). Failure modes are mapped by `mapOffsiteError` (typed
   * NOT_FOUND→NOT_FOUND, NOT_PENDING/reason-length→BAD_REQUEST, unexpected→
   * INTERNAL_SERVER_ERROR with a generic message).
   */
  rejectExternalRequest: moderatorProcedure
    .input(rejectExternalRequestSchema)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError(
          'Rejecting standalone listings is restricted to civitai team'
        );
      }
      const { rejectExternalRequest } = await import(
        '~/server/services/blocks/offsite-listing.service'
      );
      try {
        await rejectExternalRequest({
          publishRequestId: input.publishRequestId,
          reviewerUserId: ctx.user.id,
          rejectionReason: input.rejectionReason,
        });
      } catch (err) {
        throw mapOffsiteError(err);
      }
      void teardownConnectAgentReviewAfterDecision(input.publishRequestId);
      return { ok: true };
    }),

  // -------------------------------------------------------------------------
  // P3b OFF-SITE MODERATION — report affordance + mod report-queue read (DARK).
  //
  // `reportListing` is any-signed-in-user (`protectedProcedure`) + rate-limited
  // (report-spam guard) — the reporter is bound to `ctx.user.id` in the service
  // (IDOR-safe) and the DB partial-unique dedups a duplicate open report.
  // `listListingReports` is a read-only `moderatorProcedure`. The mod ACTIONS
  // (delist / relist / claim / resolve / dismiss + the audit writes) land in PR3.
  // -------------------------------------------------------------------------

  /**
   * USER: report an approved off-site listing. The reporter is bound to the
   * caller (no user-supplied reporter — IDOR guard); the DB partial-unique
   * (`one_open_per_reporter`) dedups a duplicate open report → a friendly
   * CONFLICT via `mapOffsiteError`. Reporting a non-approved / missing listing →
   * NOT_REPORTABLE(BAD_REQUEST) / NOT_FOUND. Unexpected infra → INTERNAL (no leak).
   *
   * Input is `{ appListingId }` (the store's ⋮ menu) or `{ target, appRoute? }` (the running
   * app's chrome, `reportListingFromFrame`); both write the same `AppListingReport` row.
   */
  reportListing: protectedProcedure
    .use(rejectImpersonation(ACTION_UNAVAILABLE_WHILE_IMPERSONATING))
    .use(
      rateLimit(
        // Report-spam guard (mirrors the submit rate-limit idiom). The DB
        // one-open-report-per-(listing,reporter) partial-unique bounds duplicate
        // reports; this bounds the report RATE across listings.
        usageLimits('apps.listing-reports')
      )
    )
    .input(reportListingSchema)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user) throw throwAuthorizationError('Not authenticated');
      try {
        if ('target' in input) {
          const { reportListingFromFrame } = await import(
            '~/server/services/blocks/app-frame-report.service'
          );
          return await reportListingFromFrame({ user: ctx.user, input });
        }
        const { reportListing } = await import(
          '~/server/services/blocks/offsite-moderation.service'
        );
        return await reportListing({ input, userId: ctx.user.id });
      } catch (err) {
        throw mapOffsiteError(err);
      }
    }),

  /**
   * MOD: the off-site report queue (read-only in PR2; the delist/claim/resolve
   * actions land in PR3). Oldest-first (FIFO), keyset-paginated, optional `status`
   * filter; a public-safe projection (reporter chip + target listing slug/name/
   * kind — no PII/secret).
   */
  listListingReports: moderatorProcedure
    .input(listListingReportsSchema)
    .query(async ({ input }) => {
      const { listListingReports } = await import(
        '~/server/services/blocks/offsite-moderation.service'
      );
      return listListingReports(input);
    }),

  // -------------------------------------------------------------------------
  // P3b PR3/PR4 mod ACTIONS — delist / relist / claim / purge / resolve / dismiss.
  //
  // Posture: UI-dark (the mod takedown affordance renders only on the mod-only
  // store-preview surface). The SERVER gate is `moderatorProcedure` + the inner
  // `isModerator` recheck (belt + braces, mirroring approve/reject) — NOT the
  // `app-blocks-enabled` flag: that flag darkens the UI only, and mods bypass it
  // anyway, so `enforceAppBlocksFlag` here would be inert (deliberately omitted).
  // Plus `mapOffsiteError` (typed → TRPC code, no infra leak). The reviewer is bound
  // to `ctx.user.id` — never client-supplied. Each writes exactly one
  // `AppListingModerationEvent` in the same tx as its mutation. `claimListing` (PR4)
  // reassigns ownership — there is NO self-service claim endpoint (mod-only is the
  // whole boundary).
  //
  // 🔴 KIND SCOPE, CORRECTED — this block used to end "All offsite-only", and that is
  // FALSE for FOUR of the six named above. Per proc, measured rather than summarised:
  //
  //   - `delistListing` / `relistListing` — DUAL-KIND. They resolve the listing through
  //     `classifyListingForAction`, which applies NO kind filter, and then flip the
  //     backing `app_blocks.status` (approved↔suspended) for an on-site listing in the
  //     same tx. That block flip IS the runtime stop, so the on-site path is the whole
  //     point rather than an accident.
  //   - `resolveReport` / `dismissReport` — KIND-AGNOSTIC. Both route through
  //     `closeReport`, which looks the report up BY REPORT ID with no kind filter at all;
  //     upstream, `reportListing` gates only on the listing being `approved` and
  //     `listListingReports` filters only on report status. So an ON-SITE listing is
  //     reportable and its report is closeable, and any sentence here implying otherwise
  //     describes a path that demonstrably exists.
  //   - `claimListing` / `purgeListing` — genuinely OFF-SITE ONLY (they classify through
  //     `classifyOffsiteListing` and raise NOT_FOUND otherwise). These two are what the
  //     retired sentence was describing when it was written.
  //
  // 🔴 THE COUNT IS STATED EXACTLY BECAUSE AN EARLIER VERSION OF *THIS* CORRECTION SAID
  // "two of these", which asserts the other four are off-site only and re-committed the
  // error it was written to remove — the same failure, one revision later, now asserted
  // rather than inherited. If a proc's kind scope changes, edit the list above; do not
  // re-summarise it as a count with no per-proc backing.
  //
  // The correction is load-bearing, not tidying: `ListingTakedownModal` deliberately does
  // NOT kind-branch its `hide` call precisely because ONE proc serves both kinds, so a
  // maintainer who trusted the old sentence would "fix" that by adding a kind guard and
  // reach for a second on-site delist proc that does not exist.
  // `components/Apps/appListingModerationTableView.ts` states the same kind matrix on the
  // client side.
  // -------------------------------------------------------------------------

  /**
   * MOD delist an approved listing (approved → removed), DUAL-KIND. Drops out of the
   * approved-only store read path automatically; for an ON-SITE listing it also suspends
   * the backing `AppBlock` in the same tx, which is what actually stops it serving.
   * Optionally resolves a linked `reportId` in the same tx. Typed failures map via
   * `mapOffsiteError`
   * (NOT_FOUND→NOT_FOUND, NOT_TRANSITIONABLE→BAD_REQUEST, infra→INTERNAL/no leak).
   */
  delistListing: moderatorProcedure.input(delistListingSchema).mutation(async ({ ctx, input }) => {
    if (!ctx.user?.isModerator) {
      throw throwAuthorizationError('Delisting standalone listings is restricted to civitai team');
    }
    const { delistListing } = await import('~/server/services/blocks/offsite-moderation.service');
    try {
      return await delistListing({ input, reviewerUserId: ctx.user.id });
    } catch (err) {
      throw mapOffsiteError(err);
    }
  }),

  /**
   * MOD retry the offline-access cut of a taken-down connect listing ("Retry cut" on an
   * `offline-cut-failed` history row). Same boundary as `delistListing`: `moderatorProcedure`
   * plus the inner `isModerator` recheck, the actor bound to `ctx.user.id`. The service refuses
   * unless the flag is on, the listing is still taken down, and no other approved listing on the
   * client declares offline access (`retryConnectOfflineCut`).
   */
  retryConnectOfflineCut: moderatorProcedure
    .input(retryConnectOfflineCutSchema)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError('Retrying an offline access cut is restricted to moderators');
      }
      const { retryConnectOfflineCut } = await import(
        '~/server/services/blocks/offsite-moderation.service'
      );
      try {
        return await retryConnectOfflineCut({
          appListingId: input.appListingId,
          moderatorUserId: ctx.user.id,
        });
      } catch (err) {
        throw mapOffsiteError(err);
      }
    }),

  /**
   * MOD send the app's OWNER a free-text message, delivered as a notification.
   *
   * The only mod action here that changes no listing state — it exists because the
   * eleven app notification types are all event-triggered with fixed copy, so a
   * moderator who needed to tell a developer something the platform has no event for
   * had no in-product route at all (see `app-moderator-message.service.ts`).
   *
   * Same boundary as its neighbours: `moderatorProcedure` + the inner `isModerator`
   * recheck, `moderatorUserId` bound to `ctx.user.id` (never client-supplied), one
   * `AppListingModerationEvent` per send, and `mapOffsiteError` for typed failures
   * (NOT_FOUND→NOT_FOUND, RATE_LIMITED→TOO_MANY_REQUESTS, BLOCKED_LINK/INVALID_TEXT→
   * BAD_REQUEST, infra→INTERNAL with no leak).
   *
   * 🔴 NO `rateLimit()` MIDDLEWARE HERE ON PURPOSE — it short-circuits for moderators
   * and would cap nothing while looking like a limit. The real ceilings are the two
   * Redis windows spent inside the service
   * (`~/server/utils/app-moderator-message-rate-limit`).
   *
   * DUAL-KIND: works for an on-site or an off-site listing, and accepts a shadow
   * revision id (resolved to its parent), because the owner resolver handles all three
   * and a moderator should not have to know which they pasted.
   */
  messageAppOwner: moderatorProcedure
    .input(messageAppOwnerSchema)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError('Messaging app owners is restricted to civitai team');
      }
      const { messageAppOwner } = await import(
        '~/server/services/blocks/app-moderator-message.service'
      );
      try {
        return await messageAppOwner({ input, moderatorUserId: ctx.user.id });
      } catch (err) {
        throw mapOffsiteError(err);
      }
    }),

  /** REVIEW THREAD: the submission header its developer side sees (no user ids). */
  getReviewThreadSubject: reviewThreadProcedure
    .input(reviewThreadSubjectSchema)
    .query(async ({ ctx, input }) => {
      const { getReviewThreadSubject } = await import(
        '~/server/services/blocks/app-review-thread.service'
      );
      try {
        return await getReviewThreadSubject({
          subjectId: input.subjectId,
          viewer: { userId: ctx.user.id, isModerator: actsAsModerator(ctx) },
        });
      } catch (err) {
        throw mapOffsiteError(err);
      }
    }),

  /** REVIEW THREAD: the messages, oldest first, for the developer side or a moderator. */
  listReviewMessages: reviewThreadProcedure
    .input(reviewThreadSubjectSchema)
    .query(async ({ ctx, input }) => {
      const { listReviewMessages } = await import(
        '~/server/services/blocks/app-review-thread.service'
      );
      try {
        return await listReviewMessages({
          subjectId: input.subjectId,
          viewer: { userId: ctx.user.id, isModerator: actsAsModerator(ctx) },
        });
      } catch (err) {
        throw mapOffsiteError(err);
      }
    }),

  /**
   * REVIEW THREAD: post a message; the other side is notified (`routeReply`). The flag is checked
   * before the rate limit, so nothing is counted while the feature is off. `rateLimit()` skips
   * moderators, so it caps developers only; a moderator's reply goes to the developer side of one
   * request, which is the bound on a moderator.
   */
  postReviewMessage: guardedProcedure
    .use(rejectImpersonation(REVIEW_MESSAGE_REFUSED))
    .use(isFlagProtected('appReviewReplies'))
    .use(rateLimit(usageLimits('apps.review-replies')))
    .input(postReviewMessageSchema)
    .mutation(async ({ ctx, input }) => {
      const { postReviewMessage } = await import(
        '~/server/services/blocks/app-review-thread.service'
      );
      try {
        return await postReviewMessage({
          input,
          viewer: { userId: ctx.user.id, isModerator: actsAsModerator(ctx) },
        });
      } catch (err) {
        throw mapOffsiteError(err);
      }
    }),

  /** MOD: threads whose latest message is a developer's that went to no one (the queue badge). */
  countRepliesAwaitingQueue: reviewThreadModeratorProcedure.query(async () => {
    const { countRepliesAwaitingQueue } = await import(
      '~/server/services/blocks/app-review-thread.service'
    );
    return { count: await countRepliesAwaitingQueue() };
  }),

  /** MOD: threads whose latest message is a developer's, oldest first (the queue's Replies tab). */
  listRepliesAwaitingModerator: reviewThreadModeratorProcedure.query(async () => {
    const { listRepliesAwaitingModerator } = await import(
      '~/server/services/blocks/app-review-thread.service'
    );
    return listRepliesAwaitingModerator();
  }),

  /**
   * MOD relist a removed listing (removed → approved), DUAL-KIND — the inverse of
   * `delistListing`, and the reason `hide` is the REVERSIBLE takedown. For an ON-SITE
   * listing it also un-suspends the backing `AppBlock` (suspended → approved) in the same
   * tx, so the app serves again.
   */
  relistListing: moderatorProcedure.input(relistListingSchema).mutation(async ({ ctx, input }) => {
    if (!ctx.user?.isModerator) {
      throw throwAuthorizationError('Relisting standalone listings is restricted to civitai team');
    }
    const { relistListing } = await import('~/server/services/blocks/offsite-moderation.service');
    try {
      return await relistListing({ input, reviewerUserId: ctx.user.id });
    } catch (err) {
      throw mapOffsiteError(err);
    }
  }),

  /**
   * MOD claim (reassign ownership of) an approved/removed off-site listing (PR4) —
   * the mod-arbitrated ownership transfer. Reassigns `AppListing.userId` to a
   * mod-verified `targetUserId`; the historical `AppListingPublishRequest`
   * submitter is left INTACT. `moderatorProcedure` + `isModerator` recheck is the
   * WHOLE trust boundary — there is deliberately NO `protectedProcedure` self-claim
   * endpoint (a user cannot claim their own listing). Typed failures map via
   * `mapOffsiteError` (NOT_FOUND→NOT_FOUND, NOT_TRANSITIONABLE/INVALID_TARGET_USER→
   * BAD_REQUEST, infra→INTERNAL with no leak).
   */
  claimListing: moderatorProcedure.input(claimListingSchema).mutation(async ({ ctx, input }) => {
    if (!ctx.user?.isModerator) {
      throw throwAuthorizationError(
        'Reassigning standalone listings is restricted to civitai team'
      );
    }
    const { claimListing } = await import('~/server/services/blocks/offsite-moderation.service');
    try {
      return await claimListing({ input, reviewerUserId: ctx.user.id });
    } catch (err) {
      throw mapOffsiteError(err);
    }
  }),

  /**
   * MOD hard-delete (purge) a listing — the final expunge + the self-clean primitive.
   * Valid targets are any OFF-SITE listing, or an ON-SITE **orphan pre-approval draft**
   * (never approved, not a shadow revision). The on-site arm exists because
   * `rejectRequest` no longer deletes that draft as a side-effect (clawgate #302), so a
   * mod who genuinely wants a rejected submission's slug and media gone asks for it here
   * — with a reason and an audit event — instead of it riding on every reject.
   * Anything else (an approved/removed on-site listing, a shadow revision, a missing
   * row) raises the same generic NOT_FOUND, so a caller cannot probe kind or status.
   *
   * Writes the audit event BEFORE the delete so the event row
   * survives at the ROW level for audit/compliance (SetNull FK + slug snapshot). It
   * is NOT retrievable via the per-listing history read (`listModerationEvents`)
   * once purged — the FK is nulled, so post-purge it's reachable only via the actor
   * index / raw SQL (a slug-keyed orphaned-events read path is deferred to pre-GA).
   * Destructive — the UI gates it behind a confirm.
   */
  purgeListing: moderatorProcedure.input(purgeListingSchema).mutation(async ({ ctx, input }) => {
    if (!ctx.user?.isModerator) {
      throw throwAuthorizationError('Purging standalone listings is restricted to civitai team');
    }
    const { purgeListing } = await import('~/server/services/blocks/offsite-moderation.service');
    try {
      return await purgeListing({ input, reviewerUserId: ctx.user.id });
    } catch (err) {
      throw mapOffsiteError(err);
    }
  }),

  /** MOD resolve a pending report (pending → resolved) + audit event. */
  resolveReport: moderatorProcedure.input(resolveReportSchema).mutation(async ({ ctx, input }) => {
    if (!ctx.user?.isModerator) {
      throw throwAuthorizationError('Resolving reports is restricted to civitai team');
    }
    const { resolveReport } = await import('~/server/services/blocks/offsite-moderation.service');
    try {
      await resolveReport({ input, reviewerUserId: ctx.user.id });
    } catch (err) {
      throw mapOffsiteError(err);
    }
    return { ok: true };
  }),

  /** MOD dismiss a pending report (pending → dismissed) + audit event. */
  dismissReport: moderatorProcedure.input(dismissReportSchema).mutation(async ({ ctx, input }) => {
    if (!ctx.user?.isModerator) {
      throw throwAuthorizationError('Dismissing reports is restricted to civitai team');
    }
    const { dismissReport } = await import('~/server/services/blocks/offsite-moderation.service');
    try {
      await dismissReport({ input, reviewerUserId: ctx.user.id });
    } catch (err) {
      throw mapOffsiteError(err);
    }
    return { ok: true };
  }),

  /** MOD per-listing moderation history (audit trail), newest-first, keyset. */
  listModerationEvents: moderatorProcedure
    .input(listModerationEventsSchema)
    .query(async ({ input }) => {
      const { listModerationEvents } = await import(
        '~/server/services/blocks/offsite-moderation.service'
      );
      return listModerationEvents(input);
    }),

  // -------------------------------------------------------------------------
  // W13 POST-APPROVAL LISTING MANAGEMENT (Phase 1).
  //
  // 🔴 THIS HEADING USED TO END "— DARK", and it was false for ALL FIVE procs below:
  // `unpublishOwnListing`, `republishOwnListing` and `listMyListingModerationEvents` are
  // reached from the owner-facing publishing surface, and both reset procs from the
  // moderator surfaces (the /apps/review management table, and the store listing detail
  // page's `⋮` menu via `components/Apps/ListingTakedownModal.tsx`). The per-proc note on
  // `resetOnsiteListingToPending` below already said so; this heading — the thing anyone
  // scanning the file reads first — still announced the opposite 50 lines earlier. Same
  // shape as the kind-scope correction above: the detail was right and the summary was
  // wrong, which is exactly why a summary must be re-read whenever the detail changes.
  //
  // `resetListingToPending` is a MOD action (`moderatorProcedure` + `isModerator`
  // recheck, same posture as delist/relist/claim/purge). The three owner procs
  // (`unpublishOwnListing` / `republishOwnListing` / `listMyListingModerationEvents`)
  // are `appDeveloperProcedure` (mods + app-dev-testers) and are bound to the caller
  // in the service (owner-only, else NOT_OWNED → FORBIDDEN). All typed failures map
  // via `mapOffsiteError` (no infra leak).
  //
  // 🔴 KIND SCOPE, CORRECTED — this used to end "Offsite-only in the service", and that
  // is only half true. `resetListingToPending` IS offsite-only (its in-tx re-read raises
  // NOT_FOUND on `kind !== 'offsite'`; on-site goes through the separate
  // `resetOnsiteListingToPending` below). The OWNER procs are NOT: `unpublishOwnListing`
  // and `republishOwnListing` are dual-kind and flip the backing `AppBlock` for an
  // on-site listing, which is a full takedown/restore rather than a store-visibility
  // toggle. Their own service-side headers already said so; only this summary was stale.
  // -------------------------------------------------------------------------

  /**
   * MOD reset an approved off-site listing back into the review queue (approved →
   * pending) — mints a fresh pending publish request owned by the listing owner so a
   * mod can re-approve/reject it through the existing flow, writes a `reset-to-pending`
   * audit event, and notifies the owner. Typed failures map via `mapOffsiteError`
   * (NOT_FOUND→NOT_FOUND, NOT_TRANSITIONABLE→BAD_REQUEST, infra→INTERNAL/no leak).
   */
  resetListingToPending: moderatorProcedure
    .input(resetListingToPendingSchema)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError(
          'Resetting standalone listings is restricted to civitai team'
        );
      }
      const { resetListingToPending } = await import(
        '~/server/services/blocks/offsite-moderation.service'
      );
      try {
        return await resetListingToPending({ input, reviewerUserId: ctx.user.id });
      } catch (err) {
        throw mapOffsiteError(err);
      }
    }),

  /**
   * MOD reset an approved ON-SITE (hosted app-block) listing back into the block
   * review queue (approved → pending) — the W13-deferred onsite reset, now built.
   * Suspends the backing block (the real runtime stop), clones the latest approved
   * `AppBlockPublishRequest` into a fresh pending one (assets/version KEPT, NO owner
   * resubmit) so it re-enters `listPendingRequests`, writes a `reset-to-pending` audit
   * event, and notifies the owner; a mod re-approves it through the existing block
   * review flow (which restores the listing + un-suspends the block).
   *
   * 🔴 NO LONGER DARK — this used to say "DARK backend capability — no UI wiring yet".
   * It has TWO callers now: the /apps/review management table's Reset action, and the
   * store listing detail page's `⋮` → "Unpublish and send back to review"
   * (`components/Apps/ListingTakedownModal.tsx`, which routes by kind between this and
   * the off-site `resetListingToPending`). Changing this proc's shape or its kind guard
   * breaks both.
   *
   * Same input shape + posture as the offsite reset; typed failures map via
   * `mapOffsiteError` (NOT_FOUND→NOT_FOUND, NOT_TRANSITIONABLE→BAD_REQUEST).
   */
  resetOnsiteListingToPending: moderatorProcedure
    .input(resetListingToPendingSchema)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError('Resetting on-site listings is restricted to civitai team');
      }
      const { resetOnsiteListingToPending } = await import(
        '~/server/services/blocks/offsite-moderation.service'
      );
      try {
        return await resetOnsiteListingToPending({ input, reviewerUserId: ctx.user.id });
      } catch (err) {
        throw mapOffsiteError(err);
      }
    }),

  /**
   * OWNER unpublish their OWN approved off-site listing (approved → removed) — a
   * self-service visibility toggle (no re-review). Owner-bound in the service
   * (NOT_OWNED→FORBIDDEN); NOT_TRANSITIONABLE when not approved. Typed failures map
   * via `mapOffsiteError`.
   */
  unpublishOwnListing: appDeveloperProcedure
    .use(rejectImpersonation(UNPUBLISH_REFUSED))
    .use(rateLimit(usageLimits('apps.listing-changes')))
    .input(unpublishOwnListingSchema)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user) throw throwAuthorizationError('Not authenticated');
      const { unpublishOwnListing } = await import(
        '~/server/services/blocks/offsite-moderation.service'
      );
      try {
        return await unpublishOwnListing({ input, userId: ctx.user.id });
      } catch (err) {
        throw mapOffsiteError(err);
      }
    }),

  /**
   * OWNER republish their OWN owner-unpublished off-site listing (removed →
   * approved). 🔴 Allowed ONLY when the listing's most-recent moderation event is an
   * `owner-unpublish` — a listing a MODERATOR removed (delist/purge) is FORBIDDEN to
   * self-restore (the load-bearing safety guard, in the service). Owner-bound. Typed
   * failures map via `mapOffsiteError` (NOT_OWNED/FORBIDDEN→FORBIDDEN,
   * NOT_TRANSITIONABLE→BAD_REQUEST).
   */
  republishOwnListing: appDeveloperProcedure
    .use(rejectImpersonation(UNPUBLISH_REFUSED))
    .use(rateLimit(usageLimits('apps.listing-changes')))
    .input(republishOwnListingSchema)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user) throw throwAuthorizationError('Not authenticated');
      const { republishOwnListing } = await import(
        '~/server/services/blocks/offsite-moderation.service'
      );
      try {
        return await republishOwnListing({ input, userId: ctx.user.id });
      } catch (err) {
        throw mapOffsiteError(err);
      }
    }),

  /**
   * OWNER per-listing moderation history for a listing the caller OWNS (the "why was
   * this hidden / un-approved" view). Owner-bound in the service (NOT_FOUND on a
   * missing listing, NOT_OWNED→FORBIDDEN otherwise); same PII-safe projection as the
   * mod `listModerationEvents`.
   */
  listMyListingModerationEvents: appDeveloperProcedure
    .input(listMyListingModerationEventsSchema)
    .query(async ({ ctx, input }) => {
      if (!ctx.user) throw throwAuthorizationError('Not authenticated');
      const { listMyListingModerationEvents } = await import(
        '~/server/services/blocks/offsite-moderation.service'
      );
      try {
        return await listMyListingModerationEvents({ input, userId: ctx.user.id });
      } catch (err) {
        throw mapOffsiteError(err);
      }
    }),

  /**
   * MOD: store items awaiting review (new items plus staged edits), or the approved / hidden
   * lists. `moderatorProcedure` is the server half of `isAppReviewer`, the `/apps/review` gate.
   */
  listSubListingQueue: moderatorProcedure
    .input(listSubListingQueueSchema)
    .query(async ({ input }) => {
      const { listSubListingQueue } = await import(
        '~/server/services/blocks/app-sub-listing.service'
      );
      try {
        return await listSubListingQueue(input);
      } catch (err) {
        throw mapSubListingError(err);
      }
    }),

  /** MOD: the tab-label count — new pending items plus staged edits. 0 while the tables are absent. */
  countSubListingQueue: moderatorProcedure.query(async () => {
    const { countSubListingQueue } = await import(
      '~/server/services/blocks/app-sub-listing.service'
    );
    return { count: await countSubListingQueue() };
  }),

  /**
   * The signed-in user's own catalog items: what off-site platforms listed under their name
   * (account settings). Not behind the `app-store-sub-listings` flag, which gates only the store
   * grid; the platforms sync and moderators review without it.
   */
  listMyCatalogSubListings: protectedProcedure.query(async ({ ctx }) => {
    const { listMyCatalogSubListings } = await import(
      '~/server/services/blocks/app-sub-listing.service'
    );
    try {
      return await listMyCatalogSubListings(ctx.user.id);
    } catch (err) {
      throw mapSubListingError(err);
    }
  }),

  /** Withdraw one of the caller's own catalog items. Someone else's item is NOT_FOUND. */
  withdrawMyCatalogSubListing: protectedProcedure
    .use(rejectImpersonation(LISTING_REFUSED))
    .input(withdrawMyCatalogSubListingSchema)
    .mutation(async ({ ctx, input }) => {
      const { withdrawMyCatalogSubListing } = await import(
        '~/server/services/blocks/app-sub-listing.service'
      );
      try {
        return await withdrawMyCatalogSubListing({ userId: ctx.user.id, id: input.id });
      } catch (err) {
        throw mapSubListingError(err);
      }
    }),

  /** MOD: approve / hide / restore / approve-edit / reject-edit. Stamps `moderated_by_id`. */
  moderateSubListing: moderatorProcedure
    .input(moderateSubListingSchema)
    .mutation(async ({ ctx, input }) => {
      const { moderateSubListing } = await import(
        '~/server/services/blocks/app-sub-listing.service'
      );
      try {
        return await moderateSubListing({ input, moderatorId: ctx.user.id });
      } catch (err) {
        throw mapSubListingError(err);
      }
    }),

  /**
   * MOD: the ALL-STATUS listings management table (W13 post-approval mgmt, P2) —
   * every lifecycle status (draft|pending|approved|rejected|removed), keyset-
   * paginated, optional status/kind/search filters. Read-only `moderatorProcedure`
   * (mirrors the sibling mod-read queues `listPendingRequests`/`listListingReports`
   * — mod-only server-side; the client gates rendering on the app-blocks flag +
   * treats a query error as "render nothing"). The per-row lifecycle ACTIONS reuse
   * the merged Phase 1 procs (resetListingToPending / delist / relist / claim /
   * purge) + the off-site approve/reject review flow.
   */
  listAllListingsForModeration: moderatorProcedure
    .input(listAllListingsForModerationSchema)
    .query(async ({ input }) => {
      const { listAllListingsForModeration } = await import(
        '~/server/services/blocks/app-listing.service'
      );
      return listAllListingsForModeration(input);
    }),

  // -------------------------------------------------------------------------
  // P2a UNIFIED STORE READ PATH (over BOTH kinds) — publicProcedure, DARK.
  //
  // Parallel-run: these serve the unified `/apps` store from `AppListing` and
  // live ALONGSIDE the existing AppBlock-backed `blocks.listAvailable` /
  // `blocks.getAppDetail`. The UI switch + cutover are LATER PRs — this PR wires
  // no UI and does NOT touch the AppBlock read path.
  //
  // EXPOSURE / SECURITY: approved-only, PUBLIC-ALLOWLIST projections only
  // (see app-listing-read.schema DTOs — no trustTier / raw iframe.src / OAuth
  // secrets / owner PII beyond the public creator chip / DB status). No per-user
  // data. Maturity-gated (r/x hidden off a red-capable host). Dark behind the
  // mod-segmented App Blocks flag (empty page / NOT_FOUND when off).
  // -------------------------------------------------------------------------

  /** Unified store listing over BOTH kinds — approved rows, keyset-paginated. */
  listAvailable: publicProcedure
    .use(enforceAppListingsReadFlag)
    .use(rateLimit(usageLimits('apps.marketplace-reads')))
    .input(listAppListingsSchema)
    .query(async ({ ctx, input }) => {
      const { scope, floor } = applyStoreGates(ctx, 'trpc-list');
      if (scope === 'none') {
        return { items: [], nextCursor: undefined };
      }
      const { DB_READS, listStoreGrid, storeGridRequest } = await import(
        '~/server/services/blocks/app-index-search.service'
      );
      // A failure to load the read-model module leaves the page on the database.
      const readModel = await import(
        '~/server/services/blocks/app-listings-read-model-shadow.service'
      ).catch(() => null);
      // The sub-listing opt-in and the index switch meet the viewer's flags there.
      const [opts, routing] = storeGridRequest(input, {
        features: ctx.features,
        redCapable: isRedCapableRequest(ctx),
        scope,
        floor,
        viewer: listingViewerFromCtx(ctx),
        viewerBrowsingLevel: getRequestBrowsingLevel(ctx),
      });
      // Behind `app-listings-read-model`. At `serve`, a page the index does not search is read from
      // the listings read model when it can answer this viewer, else from the database. At
      // `shadow`, the page the database served is asked of the read model, with the same options,
      // off the response path (never awaited, never throws into the request).
      // The mode is resolved once, so serving and shadowing cannot see two different answers.
      const mode = readModel?.listingReadModelMode('grid');
      const page = await listStoreGrid(
        input,
        opts,
        routing,
        readModel
          ? {
              ...DB_READS,
              gridPage: (i, o) =>
                readModel.serveListingPage(
                  'grid',
                  i,
                  o,
                  () => DB_READS.listAvailableListings(i, o),
                  mode
                ),
            }
          : DB_READS
      );
      readModel?.shadowListingPage('grid', input, opts, page, mode);
      return page;
    }),

  /**
   * The CALLER's apps for the `/apps` "My apps" home — full-page apps they have granted,
   * bought into or recently used, and off-site apps they have consented to. Derived from
   * existing rows only; see `my-apps.logic.ts` for the membership rules.
   *
   * 🔴 NO INPUT, ON PURPOSE: the user is `ctx.user.id` and nothing else. Same store gates as
   * `listAvailable` (scope + audience floor, so a listing appears only if this viewer could
   * open it in the store), but a dark scope REJECTS rather than returning an empty list: this
   * is a signed-in surface behind the same flag as the page, not an anon-capable grid.
   *
   * Returns the derived `apps`, the viewer's "Remove from My apps" `hidden` map (slug → ISO
   * time), `removedCount` and `removedSlugsByListingId` (listing id → slug of each row a hide
   * dropped). Hidden apps are filtered out BEFORE the row cap, so they do not take slots. The
   * rule and why the dropped-row map exists: `my-apps-hidden.ts`.
   */
  listMyApps: protectedProcedure
    .use(enforceAppListingsReadFlag)
    .use(rateLimit(usageLimits('apps.marketplace-reads')))
    .query(async ({ ctx }) => {
      const { scope, floor } = applyStoreGates(ctx, 'trpc-my-apps');
      if (scope === 'none') {
        throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Apps are not enabled' });
      }
      const { listMyApps } = await import('~/server/services/blocks/my-apps.service');
      return listMyApps({
        userId: ctx.user.id,
        scope,
        floor,
        redCapable: isRedCapableRequest(ctx),
        viewerBrowsingLevel: getRequestBrowsingLevel(ctx),
        canOpenPage: !!ctx.features?.appBlocksPages,
      });
    }),

  /**
   * "Remove from My apps": hide one app (by listing slug) from the CALLER's `/apps` home
   * until they use it again. Writes only `User.settings.hiddenApps[slug]`, atomically (see
   * `my-apps-hidden.service.ts`). Idempotent: repeating it leaves the app hidden, with the
   * hide time moved to now. No input names a user — it is always `ctx.user.id`.
   */
  hideMyApp: protectedProcedure
    .use(enforceAppListingsReadFlag)
    .use(rateLimit(usageLimits('apps.hidden-apps')))
    .input(myAppsHideInputSchema)
    .mutation(async ({ ctx, input }) => {
      // The same dark-store refusal as `listMyApps`, read straight off the gate's ctx: not
      // through `applyStoreGates`, whose scope metric counts store READS.
      if (narrowStoreScope((ctx as { _storeScope?: unknown })._storeScope) === 'none') {
        throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Apps are not enabled' });
      }
      const { hideMyApp } = await import('~/server/services/blocks/my-apps-hidden.service');
      return hideMyApp({ userId: ctx.user.id, slug: input.slug });
    }),

  /**
   * The Undo of `hideMyApp`: drop the caller's hide for one slug. Idempotent — unhiding an
   * app that is not hidden is a no-op success.
   */
  unhideMyApp: protectedProcedure
    .use(enforceAppListingsReadFlag)
    .use(rateLimit(usageLimits('apps.hidden-apps')))
    .input(myAppsHideInputSchema)
    .mutation(async ({ ctx, input }) => {
      // The same dark-store refusal as `listMyApps`, read straight off the gate's ctx: not
      // through `applyStoreGates`, whose scope metric counts store READS.
      if (narrowStoreScope((ctx as { _storeScope?: unknown })._storeScope) === 'none') {
        throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Apps are not enabled' });
      }
      const { unhideMyApp } = await import('~/server/services/blocks/my-apps-hidden.service');
      return unhideMyApp({ userId: ctx.user.id, slug: input.slug });
    }),

  /**
   * OWNER/EDITOR: set the per-listing VISIBILITY LEVEL on a listing they hold a role on.
   *
   * `appDeveloperProcedure` is the same gate `updateListing` uses, and like that proc the
   * ROLE proof happens in the service (`resolveListingAccess`), not here — the router only
   * establishes that the caller is an authenticated app developer. D1's status gate is in
   * the service too, because the role resolver is deliberately not status-aware.
   *
   * Rate-limited on the same budget as `updateListing`: this is an authored edit, and a
   * level change busts the store catalog cache, so it is not free to repeat.
   *
   * ✅ THE MODERATOR COUNTERPART HAS LANDED — `setListingVisibilityAsModerator`, 44 lines
   * below. ⚠️ This paragraph said "DEFERRED, NOT DROPPED" and outlived the proc arriving; it
   * is the kind of claim a maintainer asks ("can a moderator set a level?") and gets a
   * confident wrong NO from. What still holds: it is a SEPARATE proc rather than a mod bypass
   * here, with a required audited reason and its event in the same transaction as the write.
   * It does oblige a human to hand-apply a DDL — the action-CHECK widen
   * `20261004120000_app_listing_mod_action_set_visibility`.
   *
   * ⚠️ WHAT SHIPPING WITHOUT THAT DDL COSTS, CORRECTED: the mod proc REFUSES CLEANLY — it
   * 500s and writes nothing. This sentence read "shipping without that is exactly how the
   * first live use changed a level and then 23514'd with no audit row", which is a true
   * account of the PRE-round-1 code (two separate round trips) and a wrong prediction about
   * this one: the level write and its event now share one interactive transaction, so the
   * 23514 rolls the level back with it. Left-as-history is not enough here, because the
   * sentence was framed as a consequence of shipping — and the wrong version inverts the
   * remediation, sending a maintainer to reconcile orphaned level changes that cannot exist.
   */
  setListingVisibility: appDeveloperProcedure
    .use(rejectImpersonation(VISIBILITY_REFUSED))
    .use(rateLimit(usageLimits('apps.listing-visibility-changes')))
    .input(setListingVisibilitySchema)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user) throw throwAuthorizationError('Not authenticated');
      const { setListingVisibilityAsOwner } = await import(
        '~/server/services/blocks/app-listing-visibility-write.service'
      );
      return setListingVisibilityAsOwner({
        appListingId: input.listingId,
        visibility: input.visibility,
        userId: ctx.user.id,
      });
    }),

  /**
   * MOD: set the per-listing VISIBILITY LEVEL on ANY listing — D2's moderator half, which
   * the backend PR deferred to this one.
   *
   * 🔴 A SEPARATE PROC RATHER THAN A MOD BYPASS IN `setListingVisibility`, and the write
   * service's header says why: admitting a moderator to the owner path would be an
   * unaudited write on someone else's listing. This one takes a REQUIRED `reason` and
   * lands a `set-visibility` moderation event in the SAME interactive transaction as the
   * level write, so a moderator cannot change a stranger's discoverability without leaving
   * a row the OWNER can read in their own listing history. 🔴 The ATOMICITY is what carries
   * that, not the write order — the shipped two-round-trip version wrote the event second
   * and a rejected insert left a committed level change with no audit row.
   *
   * 🔴 `moderatorProcedure` IS THE GATE, AND THE SERVICE DOES NOT RE-CHECK IT. That matches
   * every other mod proc in this file (`delistListing`, `relistListing`, `claimListing`,
   * `purgeListing`): the router owns the role test, the service owns the lifecycle rules.
   * The acting moderator is bound to `ctx.user.id` and is never supplied by the client.
   *
   * 🔴 THE REVIEW CEILING AND D1 STILL BIND. `applyVisibility` enforces both for every
   * caller, so a moderator cannot make a `draft` public (they approve it instead) and
   * cannot set a level on a `removed`/`rejected` listing. Moderator-ness buys the right to
   * act on someone else's listing, not the right to skip the lifecycle.
   *
   * NOT rate-limited, matching its mod siblings — a moderator acting through the queue is
   * not the abuse shape the owner path's 30/hour budget exists for.
   */
  setListingVisibilityAsModerator: moderatorProcedure
    .input(setListingVisibilityAsModeratorSchema)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user) throw throwAuthorizationError('Not authenticated');
      const { setListingVisibilityAsModerator } = await import(
        '~/server/services/blocks/app-listing-visibility-write.service'
      );
      return setListingVisibilityAsModerator({
        appListingId: input.appListingId,
        visibility: input.visibility,
        reason: input.reason,
        moderatorUserId: ctx.user.id,
      });
    }),

  /** MOD mark / unmark a listing Official. A listing's owner has no path to this flag. */
  setListingOfficial: moderatorProcedure
    .input(setListingOfficialSchema)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError('Marking apps as Official is restricted to civitai team');
      }
      const { setListingOfficialAsModerator } = await import(
        '~/server/services/blocks/app-listing-official.service'
      );
      return setListingOfficialAsModerator({
        appListingId: input.appListingId,
        isOfficial: input.isOfficial,
        moderatorUserId: ctx.user.id,
      });
    }),

  /**
   * A developer's store track record for the listing page ("4 apps · 12 reviews"): their
   * listings this viewer could find in the store, and the counted reviews on those. Same
   * store gates as `listAvailable` (scope + audience floor + host + browsing level); a dark
   * scope answers `null` without reading. Public data only — a count over store-visible rows.
   */
  getDeveloperTrackRecord: publicProcedure
    .use(enforceAppListingsReadFlag)
    .use(rateLimit(usageLimits('apps.marketplace-reads')))
    .input(getDeveloperTrackRecordSchema)
    .query(async ({ ctx, input }): Promise<DeveloperTrackRecord | null> => {
      const { scope, floor } = applyStoreGates(ctx, 'trpc-track-record');
      if (scope === 'none') return null;
      const { getDeveloperTrackRecord } = await import(
        '~/server/services/blocks/app-listing-track-record.service'
      );
      return getDeveloperTrackRecord({
        userId: input.userId,
        scope,
        floor,
        redCapable: isRedCapableRequest(ctx),
        viewerBrowsingLevel: getRequestBrowsingLevel(ctx),
      });
    }),

  /**
   * The PUBLISHED forks of one listing — "N forks" and a paged list on its store page.
   *
   * Behind the `app-blocks-fork` rollout flag: off (or absent, or Flipt down) → `null`, and the
   * page renders no fork section. Same read gates as `getAppDetail`, applied twice: the PARENT
   * must be a listing this viewer could open (`getStoreVisibleListingSummary` → else `null`, so
   * this cannot probe a hidden listing), and each FORK is counted and listed only when this viewer
   * could find it in the store (`listListingForks`). "Forked from …" attribution is NOT here — it
   * rides `getAppDetail` and is not behind the flag.
   */
  listForks: publicProcedure
    .use(enforceAppListingsReadFlag)
    .use(rateLimit(usageLimits('apps.marketplace-reads')))
    .input(listListingForksSchema)
    .query(async ({ ctx, input }): Promise<ListingForksPage | null> => {
      const { isAppBlocksForkEnabled } = await import('~/server/services/app-blocks-flag');
      if (!(await isAppBlocksForkEnabled({ user: ctx.user }))) return null;
      const { scope, floor } = applyStoreGates(ctx, 'trpc-forks');
      if (scope === 'none') return null;
      const redCapable = isRedCapableRequest(ctx);
      // An R/X parent or fork is visible only to a viewer whose browsing level includes it.
      const viewerBrowsingLevel = getRequestBrowsingLevel(ctx);
      const { getStoreVisibleListingSummary } = await import(
        '~/server/services/blocks/app-listing.service'
      );
      const parent = await getStoreVisibleListingSummary(
        { id: input.listingId },
        { redCapable, scope, floor, viewerBrowsingLevel }
      );
      if (!parent) return null;
      const [{ listListingForks }, { dbRead }] = await Promise.all([
        import('~/server/services/blocks/app-listing-forks.service'),
        import('~/server/db/client'),
      ]);
      return listListingForks(dbRead, {
        parentListingId: parent.id,
        cursor: input.cursor ?? null,
        limit: input.limit,
        scope,
        floor,
        redCapable,
        viewerBrowsingLevel,
      });
    }),

  /**
   * FORK — start a fork of a listing for the caller: picks the fork's slug, records the server-side
   * fork session (the ONLY source of the fork's provenance) and returns the seed the App Assistant
   * page hands to the sandbox service. Every gate lives in `startAppFork` (App Assistant access,
   * the `app-blocks-fork` flag, a publicly visible and forkable parent with an approved commit,
   * the per-user rate limit); the store scope comes from the same middleware every store read uses.
   */
  startFork: protectedProcedure
    .use(rejectImpersonation(LISTING_REFUSED))
    .use(enforceAppListingsReadFlag)
    .input(startForkSchema)
    .mutation(async ({ ctx, input }) => {
      const { scope } = applyStoreGates(ctx, 'trpc-fork-start');
      const { startAppFork } = await import('~/server/services/blocks/app-fork-start.service');
      return startAppFork({
        user: ctx.user,
        listingId: input.listingId,
        scope,
        redCapable: isRedCapableRequest(ctx),
        // Any signed-in viewer may fork a publicly visible listing, so "visible" includes their
        // own browsing level for an R/X parent.
        viewerBrowsingLevel: getRequestBrowsingLevel(ctx),
        req: ctx.req,
      });
    }),

  /**
   * FORK — the caller's own fork session by slug, for the App Assistant page (`?fork=<slug>`).
   * `null` for a slug that is not the caller's, missing or expired; `seed: null` once the seed URL
   * has expired. Behind the same rollout flag as `startFork`.
   */
  getForkSession: protectedProcedure.input(getForkSessionSchema).query(async ({ ctx, input }) => {
    const { isAppBlocksForkEnabled } = await import('~/server/services/app-blocks-flag');
    if (!(await isAppBlocksForkEnabled({ user: ctx.user }))) return null;
    const { getForkSessionForUser } = await import(
      '~/server/services/blocks/app-fork-start.service'
    );
    return getForkSessionForUser({ userId: ctx.user.id, forkSlug: input.forkSlug });
  }),

  /**
   * WORK ON THIS APP — the version the caller would open in App Assistant with "Work on this app"
   * (`resolveWorkTarget`): the team's newest submit, for the owner and accepted editors only.
   * `null` for anyone else (identical to a missing listing), with the `app-blocks-work-on-app`
   * flag off, or when App Assistant refuses the caller.
   */
  getWorkTarget: protectedProcedure.input(getWorkTargetSchema).query(async ({ ctx, input }) => {
    const { isAppBlocksWorkEnabled } = await import('~/server/services/app-blocks-flag');
    if (!(await isAppBlocksWorkEnabled({ user: ctx.user }))) return null;
    const { getAppAssistantRefusal } = await import(
      '~/server/services/app-assistant/app-assistant.service'
    );
    if (await getAppAssistantRefusal({ user: ctx.user, req: ctx.req })) return null;
    const [{ resolveWorkTarget }, { dbRead }] = await Promise.all([
      import('~/server/services/blocks/app-work-target.service'),
      import('~/server/db/client'),
    ]);
    return resolveWorkTarget(dbRead, { ...toWorkListingRef(input), userId: ctx.user.id });
  }),

  /**
   * WORK ON THIS APP — build and stage the seed App Assistant creates the caller's workspace copy
   * of the app from (`startAppWork`). Every gate lives there: App Assistant access, the
   * `app-blocks-work-on-app` flag, the team check (NOT_FOUND for anyone else), the per-user rate
   * limit. Writes nothing.
   */
  startWork: protectedProcedure
    .use(rejectImpersonation(LISTING_REFUSED))
    .input(workListingRefSchema)
    .mutation(async ({ ctx, input }) => {
      const { startAppWork } = await import('~/server/services/blocks/app-work-start.service');
      return startAppWork({ user: ctx.user, listing: toWorkListingRef(input), req: ctx.req });
    }),

  /**
   * WORK ON THIS APP — the source fingerprint of the version the caller would load, for the App
   * Assistant page's drift check on a `?work=` arrival (`getWorkFingerprint`). `null` for anyone
   * `getWorkTarget` answers `null`.
   */
  getWorkFingerprint: protectedProcedure
    .use(rateLimit(usageLimits('apps.work-fingerprints')))
    .input(workListingRefSchema)
    .query(async ({ ctx, input }) => {
      const { getWorkFingerprint } = await import(
        '~/server/services/blocks/app-work-start.service'
      );
      return getWorkFingerprint({ user: ctx.user, listing: toWorkListingRef(input), req: ctx.req });
    }),

  /** Per-listing public detail, by EXACTLY ONE of slug or id (approved only). */
  getAppDetail: publicProcedure
    .use(enforceAppListingsReadFlag)
    .use(rateLimit(usageLimits('apps.marketplace-reads')))
    .input(getAppListingDetailSchema)
    .query(async ({ ctx, input }) => {
      const { scope, floor } = applyStoreGates(ctx, 'trpc-detail');
      if (scope === 'none') {
        throw throwNotFoundError('Listing not found');
      }
      const { getListingDetail } = await import('~/server/services/blocks/app-listing.service');
      const detail = await getListingDetail(input, {
        redCapable: isRedCapableRequest(ctx),
        scope,
        floor,
        viewer: listingViewerFromCtx(ctx),
        // For the per-image media gate on a red-capable host (the list read passes the same).
        viewerBrowsingLevel: getRequestBrowsingLevel(ctx),
      });
      if (!detail) throw throwNotFoundError('Listing not found');
      return detail;
    }),

  /**
   * Why `getAppDetail` 404'd, when the ONLY reason is the viewer's browsing level: an R/X app
   * whose rating their level leaves out. Returns `{ contentRating }` (nothing else of the app) so
   * the detail page can show a hidden state that explains it; `null` otherwise, and the page
   * shows its ordinary NotFound. Same gates and rate limit as `getAppDetail`.
   */
  getAppHiddenState: publicProcedure
    .use(enforceAppListingsReadFlag)
    .use(rateLimit(usageLimits('apps.marketplace-reads')))
    .input(getAppListingDetailSchema)
    .query(async ({ ctx, input }) => {
      const { scope, floor } = applyStoreGates(ctx, 'trpc-detail');
      if (scope === 'none') return null;
      const { getListingHiddenByBrowsingLevel } = await import(
        '~/server/services/blocks/app-listing.service'
      );
      return getListingHiddenByBrowsingLevel(input, {
        redCapable: isRedCapableRequest(ctx),
        scope,
        floor,
        viewerBrowsingLevel: getRequestBrowsingLevel(ctx),
      });
    }),

  getAppCard: publicProcedure
    .use(enforceAppListingsReadFlag)
    .use(rateLimit(usageLimits('apps.marketplace-reads')))
    .input(getAppListingDetailSchema)
    .query(async ({ ctx, input }) => {
      const { scope, floor } = applyStoreGates(ctx, 'trpc-detail');
      if (scope === 'none') {
        throw throwNotFoundError('Listing not found');
      }
      const { getListingCard } = await import('~/server/services/blocks/app-listing.service');
      const card = await getListingCard(input, {
        redCapable: isRedCapableRequest(ctx),
        scope,
        floor,
        viewer: listingViewerFromCtx(ctx),
        viewerBrowsingLevel: getRequestBrowsingLevel(ctx),
      });
      if (!card) throw throwNotFoundError('Listing not found');
      return card;
    }),

  // -------------------------------------------------------------------------
  // REVIEW (thumbs/recommend) WRITE + READ — the write half of AppListingReview
  // (the model + the "N% recommend (M)" DISPLAY already existed; only the write
  // path + read procs + the SYNCHRONOUS metric feed were missing).
  //
  // ELIGIBILITY (locked W13 decision, enforced in the service): any signed-in
  // user EXCEPT the listing owner, for BOTH kinds, NO install/usage gate.
  //
  // SCOPE GATING: the WRITEs (`upsertReview`/`getMyReview`) are `protectedProcedure`
  // (auth REQUIRED) + `enforceAppListingsWriteFlag`, which resolves the SAME
  // `StoreVisibilityScope` the read path uses and THROWS UNAUTHORIZED only on
  // `none` (a real anon/non-store caller can't write). Each proc then threads its
  // scope into the service, which applies the shared KIND rule
  // (`scopeAdmitsListingKind`) — so a `public-external` viewer may review an
  // OFFSITE listing (all their scope shows them) and NOT an onsite one, exactly
  // matching `listReviews`'s data-layer kind filter. `listReviews` is
  // `publicProcedure` + `enforceAppListingsReadFlag` (empty page when off, same
  // posture as listAvailable).
  //
  // Zero change for mods + app-dev-testers: they resolve `full`, which admits
  // every kind. The change is that the external-only cohort
  // (`app-listings-public-external`) can now submit the reviews the store already
  // let them see — the gate's own header has the history.
  //
  // MOD control (`setReviewExclude`, below): the deferred per-review exclude path,
  // now built. `listReviews` ALREADY filters `exclude`/`tosViolation`, so the mod
  // action takes effect on the visible list with no read-path change. The report
  // half is still deferred.
  // -------------------------------------------------------------------------

  /**
   * USER: create-or-update the caller's review for a listing (thumbs/recommend),
   * feeding the recommend metric SYNCHRONOUSLY in the same tx. Self-review /
   * non-approved-listing gates are enforced in the service (FORBIDDEN / BAD_REQUEST),
   * as is the STORE-SCOPE kind gate: a `public-external` caller writing to an ONSITE
   * listing gets the same NOT_FOUND the read path gives them, never a distinguishable
   * refusal (the listing is not merely un-writable to them, it is invisible).
   */
  upsertReview: protectedProcedure
    .use(rejectImpersonation(ACTION_UNAVAILABLE_WHILE_IMPERSONATING))
    .use(enforceAppListingsWriteFlag)
    .use(rateLimit(usageLimits('apps.review-submits')))
    .input(upsertAppListingReviewSchema)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user) throw throwAuthorizationError('Not authenticated');
      const scope = applyStoreScope(ctx, 'trpc-review-write');
      const { upsertAppListingReview } = await import(
        '~/server/services/blocks/app-listing-review.service'
      );
      return upsertAppListingReview({ userId: ctx.user.id, input, scope });
    }),

  /**
   * USER: the caller's OWN review for a listing (form prefill), or null.
   *
   * Soft-fails on the kind gate (returns `null`, like `listReviews` returns an empty
   * page) rather than throwing — this is a read, and a prefill for a listing the
   * caller's scope hides is simply absent.
   */
  getMyReview: protectedProcedure
    .use(enforceAppListingsWriteFlag)
    .input(getMyAppListingReviewSchema)
    .query(async ({ ctx, input }) => {
      if (!ctx.user) return null;
      const scope = applyStoreScope(ctx, 'trpc-my-review');
      const { getMyAppListingReview } = await import(
        '~/server/services/blocks/app-listing-review.service'
      );
      return getMyAppListingReview(input.appListingId, ctx.user.id, { scope });
    }),

  /** PUBLIC: keyset-paginated reviews for a listing (newest-first, mod-filtered). */
  listReviews: publicProcedure
    .use(enforceAppListingsReadFlag)
    .use(rateLimit(usageLimits('apps.review-reads')))
    .input(listAppListingReviewsSchema)
    .query(async ({ ctx, input }) => {
      const scope = applyStoreScope(ctx, 'trpc-reviews');
      if (scope === 'none') {
        return { items: [], nextCursor: undefined };
      }
      const { listAppListingReviews } = await import(
        '~/server/services/blocks/app-listing-review.service'
      );
      return listAppListingReviews(input, { scope });
    }),

  /**
   * MOD: hide / un-hide a single review (`AppListingReview.exclude`) and move the
   * denormalized recommend counters to match, in one tx.
   *
   * Gate: `moderatorProcedure` + the inner `isModerator` recheck — the SAME idiom
   * as the delist/relist/claim/purge actions above, and the WHOLE trust boundary.
   * Deliberately NOT `enforceAppListingsWriteFlag`: that flag darkens the store UI
   * and mods bypass it anyway, so it would be inert here (matching the mod-action
   * block's own reasoning).
   *
   * NOT a delete. A hard delete would leave the denormalized aggregate permanently
   * wrong, and would let the same user file a fresh FIRST review for the listing —
   * see `setAppListingReviewExclude`'s header for the full reasoning.
   *
   * `exclude` is an explicit target state, so the mutation is IDEMPOTENT: re-hiding
   * an already-hidden review writes nothing and moves no counter. Returns
   * `changed:false` in that case rather than erroring.
   */
  setReviewExclude: moderatorProcedure
    .input(setAppListingReviewExcludeSchema)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError('Moderating app reviews is restricted to civitai team');
      }
      const { setAppListingReviewExclude } = await import(
        '~/server/services/blocks/app-listing-review.service'
      );
      return setAppListingReviewExclude(input);
    }),
});
