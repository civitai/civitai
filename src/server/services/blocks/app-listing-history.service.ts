import { TRPCError } from '@trpc/server';
import { replacedByOf, type ReplacedBy } from '~/shared/utils/publish-request-replaced';

import { dbRead } from '~/server/db/client';
import {
  decisionReviewer,
  type DecisionReviewer,
  type DecisionReviewerRow as ReviewerRow,
} from '~/server/notifications/app-review-attribution';
import { reviewUserChipSelect } from '~/server/selectors/review-user-chip.selector';
import { latestBuildAttemptSignals } from '~/server/services/blocks/build-attempts.service';
import type { BuildAttemptSignals } from '~/shared/constants/app-block-build.constants';
import { redactDeployDetailForAuthor } from '~/shared/utils/review-boot-check';
import {
  reviewBuildAuthorView,
  withoutBuildExcerpt,
  type ReviewBuildAuthorView,
} from '~/shared/utils/review-build-author-view';
import { staffSubmissionOf, type StaffSubmission } from '~/shared/utils/publish-request-on-behalf';
import { isDecidedReviewStatus } from '~/shared/utils/app-review-thread';
import {
  canonicalOwnerWhereBranches,
  listingEditorRole,
  resolveListingAccess,
} from '~/server/services/blocks/app-access.service';

/**
 * ONE APP'S SUBMISSION HISTORY — the per-row, fetched-on-expand read behind the merged
 * `/apps/mine` table.
 *
 * ## 🔴 THERE ARE TWO PUBLISH-REQUEST TABLES AND THEY ARE NOT DUPLICATES
 *
 * `app_block_publish_requests` and `app_listing_publish_requests` BOTH carry rows for
 * on-site apps (`app_listing_publish_requests.kind` is `CHECK (kind IN
 * ('onsite','offsite'))`, and production holds 47 approved on-site rows in it). Read
 * naively that looks like one stream written twice, and a merged history would render every
 * on-site app's past twice over. It is not. Resolved by reading the WRITERS, which is the
 * only thing that settles it — "whichever table looks newer" would have picked wrong:
 *
 *   - **`app_block_publish_requests` — the CODE/VERSION stream.** Every writer is in
 *     `publish-request.service.ts` (`submitApp` / `submitVersion` / approve / reject /
 *     withdraw / the deploy-state callbacks) plus the suspend→re-queue clone in
 *     `offsite-moderation.service.ts`. A row carries `version`, `manifest`, `bundleKey`,
 *     `bundleSha256` and the `deployState` lifecycle. This is the authority for "what code
 *     did I ship, and did it build".
 *   - **`app_listing_publish_requests` — the STORE-LISTING stream.** A row records a change
 *     to the STORE LISTING (name, tagline, media, category), never a code submission.
 *
 *     🔴 THE WRITER SET IS NOT ENUMERATED HERE, DELIBERATELY. It is pinned as
 *     `LISTING_REQUEST_PRODUCERS` in
 *     `src/server/services/blocks/__tests__/offsite-listing.onsite-revision.service.test.ts`,
 *     which fails when the set GROWS **or** SHRINKS and records each producer's kind and
 *     shadow-ness beside it. Read that; do not restate it.
 *
 *     🔴 AND DO NOT REASON "on-site row ⇒ shadow revision" — that is FALSE, and this
 *     paragraph asserted it until 2026-09-12. Two producers emit `kind: 'onsite'`, not one:
 *     `submitListingRevision` (always SHADOW) and `routeRepublishToReviewInTx` (owner
 *     republish, **NON**-shadow, targeting the live listing). **Discriminate on
 *     `revisionOfId`, never on `kind`.** The same correction was already written at
 *     `REVIEWABLE_LISTING_KINDS` in `offsite-listing.service.ts` and at
 *     `OffsiteReviewQueue.tsx`'s `kind === 'onsite'` branch — while TWO copies went on
 *     asserting the opposite: this docstring and the one on this service's own test
 *     suite. Both are corrected together, because fixing only the one a card names is
 *     how the other becomes the next card.
 *
 *     ⚠ The prose that used to sit here named a COUNT and a closed set of three writers.
 *     Both went stale the day a fourth landed (#4440) and nothing could notice, which is
 *     exactly why the claim now lives only where a test asserts it.
 *
 * **So the authoritative table depends on the question.** For an on-site app's VERSION
 * history it is `app_block_publish_requests`; for its LISTING-revision history it is
 * `app_listing_publish_requests`; for an off-site app there is no code, so the listing
 * table is the whole story. They are disjoint event streams over one app, which is why
 * this function UNIONS them and tags each entry with its `source` instead of deduplicating.
 * A dedup step here would silently drop real history.
 */

/** Which stream an entry came from. Rendered as the entry's "what changed" label. */
export type ListingHistorySource = 'version' | 'listing';

/** One event in an app's history, newest-first when returned. */
export type ListingHistoryEntry = {
  id: string;
  source: ListingHistorySource;
  /** `pending | approved | rejected | withdrawn`. NOTE: never `removed` — that is a
   *  LISTING status and lives on the row, not on a request. */
  status: string;
  /** Semver, on `version` entries only. `null` for a listing revision. */
  version: string | null;
  submittedAt: Date;
  reviewedAt: Date | null;
  rejectionReason: string | null;
  approvalNotes: string | null;
  /** Who decided it — see {@link DecisionReviewer}. `null` on an undecided entry. */
  reviewer: DecisionReviewer | null;
  /** Author-written note, on `listing` entries only. */
  changelog: string | null;
  /** `building | deploying | live | failed`, on `version` entries only. */
  deployState: string | null;
  deployUpdatedAt: Date | null;
  /**
   * The build/deploy failure detail, ONLY on an approved `version` entry whose deploy
   * failed — see {@link authorFailureDetail}. `null` everywhere else.
   *
   * 🔴 TENANT-INFLUENCED BYTES (a sanitized build-log excerpt). This read authorizes
   * owner ∪ accepted seat, so an app's collaborators see it too — deliberately: they
   * work on the same code. The moderator lists (`listVersionHistory`,
   * `listApprovedRequests`) do not select it.
   */
  deployDetail: string | null;
  /**
   * The failed step and failure class of the version's latest build attempt, under the same
   * approved + failed rule as `deployDetail`; `null` elsewhere, and when the attempt history
   * is unavailable. Structured values the server derived, not build output.
   */
  buildSignals: BuildAttemptSignals | null;
  /**
   * A PENDING `version` entry's build check (the build gate), as its author is told it
   * (`reviewBuildAuthorView`): checking, passed, or the app's own build failure with the
   * redacted excerpt. `null` on every other entry. The excerpt goes only to the app's own team
   * (owner or accepted seat); any other reader (a moderator) gets the state and step with
   * `excerpt: null`.
   */
  reviewBuild: ReviewBuildAuthorView | null;
  /**
   * May THIS caller withdraw this request?
   *
   * 🔴 A SERVER-COMPUTED VERDICT, not a raw `submittedByUserId` for the client to compare.
   * Both withdraw procs are SUBMITTER-scoped — `withdrawExternalRequest` and
   * `withdrawRequest` each throw NOT_OWNED unless `submittedByUserId === userId` — so an
   * accepted collaborator, a transfer recipient and a moderator-claimed owner (precisely
   * the three populations this page exists to serve) would otherwise be offered a button
   * that can only ever red-toast.
   *
   * Carrying the verdict rather than the id keeps the rule in ONE place, on the side that
   * owns it, and avoids handing a seat-holder another user's id for no consumer — the same
   * discipline `MyAppListing` applies to `connectClientId`. `false` here is not an
   * authorization boundary: the procs are still the gate and are unchanged.
   */
  canWithdraw: boolean;
  /**
   * A `version` entry Civitai staff submitted on the owner's behalf (a platform update): who
   * filed it, for the "Staff submission" label. `null` for every other entry.
   */
  staffSubmission: StaffSubmission | null;
  /**
   * May THIS caller open the review conversation on this request? Server-computed for the same
   * reason as `canWithdraw`: the thread admits the app's current OWNER only (and moderators, on
   * their own review surface), so an accepted editor, who sees this history, would otherwise be
   * offered a link that can only answer "not found". Decided requests only.
   */
  canConverse: boolean;
  /**
   * A `version` entry its submitter REPLACED by sending a newer version while it waited for review
   * (status `withdrawn`): the version that replaced it. `null` on every other entry.
   */
  replacedBy: ReplacedBy | null;
};

/** Hard cap. An app with more history than this is pathological, not paginated. */
export const LISTING_HISTORY_LIMIT = 50;

/**
 * The `where` that finds an on-site listing's CODE requests — or `null` when there is no
 * code stream to look for at all.
 *
 * 🔴 `app_block_publish_requests.app_block_id` IS NULL UNTIL APPROVE. `submitApp` writes
 * `appBlockId: existingApp?.id ?? null` (`publish-request.service.ts`), and the FK is
 * backfilled only in the approve path. Keying this query on `appBlockId` ALONE therefore
 * made an entire population invisible — measured on production 2026-08-20:
 * **3 of 3 `rejected`** and **27 of 33 `withdrawn`** block requests carry a NULL FK. A
 * developer who clicked "your app was rejected" (a notification this PR repoints at
 * `/apps/mine`) landed on a page that knew nothing about it, and a pending first version
 * rendered "No submissions yet for this app." with no status and no Withdraw.
 *
 * 🔴 THE FALLBACK IS `slug`, AND IT MUST BE OWNER-SCOPED. `slug` is the identity that
 * carries a first request across its whole lifecycle (it is NOT NULL on the request and
 * `app_listings_slug_key` is unconditionally UNIQUE), so it is the only join left when the
 * FK is null. But a slug can be RELEASED — a first version that is WITHDRAWN deletes its
 * draft listing, and a mod `purgeListing` on an orphan draft does the same — so the slug
 * can later belong to a DIFFERENT user. An unscoped slug match would hand that new owner
 * the previous applicant's rejection reason.
 *
 * (A REJECT no longer releases the slug — clawgate #302 — but that shrinks the population
 * this guard protects, it does not retire the guard: withdraw and purge still do.)
 * Scoping to the listing's CANONICAL OWNER (never to the viewer) closes that without
 * re-introducing the submitter-scoping bug: an accepted collaborator still sees the
 * owner's history, because the scope names the owner and not the caller.
 *
 * 🔴 GATED ON `kind === 'onsite'`, AND THAT IS A DELIBERATE BEHAVIOUR CHANGE, not a no-op.
 * For an ORDINARY off-site listing the null `appBlockId` was already keeping it out of the
 * block table, so the gate is redundant there. It is NOT redundant for the shape
 * `mapAppBlockToListing` can mint — `kind: 'offsite'` WITH a non-null `appBlockId`, which
 * `resolveListingAccess` explicitly supports and `app-access.kind-aware-owner.test.ts`
 * pins (issue #3844). On that shape the previous `appBlockId ? … : null` DID run the block
 * query; this gate now refuses it.
 *
 * That is a tightening in the right direction, and it is worth stating rather than letting
 * it look incidental: an off-site listing's backing block is a legacy artefact, not the app
 * the store presents, so surfacing its code stream would show an author a version history
 * for something they do not publish — and `capabilitiesForKind('offsite').submitVersion` is
 * `false` for exactly that reason. The read now agrees with the capability table.
 *
 * Dropping the gate also re-opens the slug query against the code stream for every external
 * app, which is the louder half of what it prevents.
 */
export function blockRequestWhereForListing(access: {
  kind: string;
  appBlockId: string | null;
  slug?: string | null;
  ownerUserId: number | null;
}): Record<string, unknown> | null {
  if (access.kind !== 'onsite') return null;
  const branches: Record<string, unknown>[] = [];
  if (access.appBlockId) branches.push({ appBlockId: access.appBlockId });
  // The null-FK branch. Both clauses are load-bearing: `slug` finds the row, the owner
  // scope is what stops a recycled slug leaking a stranger's review.
  //
  // 🔴 STATED NARROWLY, because the scope names the CURRENT owner. On a listing acquired
  // by TRANSFER or by a moderator CLAIM, pre-approval requests submitted by the PREVIOUS
  // holder still do not surface — their `submitted_by_user_id` is someone else's. That is
  // not a regression (they were unreachable before this too) and it is the conservative
  // direction, but this branch does NOT restore first-version history for those two
  // populations; it restores it for an owner who submitted it themselves.
  if (access.slug && typeof access.ownerUserId === 'number') {
    branches.push({ slug: access.slug, submittedByUserId: access.ownerUserId });
  }
  if (branches.length === 0) return null;
  return branches.length === 1 ? branches[0] : { OR: branches };
}

/**
 * Mirror of what the two withdraw procs will actually decide.
 *
 * 🔴 IT RESTATES THE PROC'S REFUSAL, it does not replace it. `withdrawRequest`
 * (`publish-request.service.ts`) and `withdrawExternalRequest`
 * (`offsite-listing.service.ts`) both refuse NOT_OWNED unless the caller IS the submitter,
 * and both refuse a non-`pending` request. Rendering a control the server will refuse is
 * how the three populations this page serves each got a button that only red-toasts.
 */
export function canWithdrawRequest(
  status: string,
  submittedByUserId: number | null | undefined,
  viewerUserId: number
): boolean {
  return status === 'pending' && submittedByUserId === viewerUserId;
}

/**
 * The `deploy_detail` an author may see for one CODE request, or `null`.
 *
 * 🔴 PROJECTED ONLY FOR `approved` + `failed`, because the column means different things
 * on different rows and only that one is the author's failure detail:
 *
 *   - a PENDING row in the moderator review sandbox stores a JSON blob there (the review
 *     preview's state, including its preview host) — moderator data, not the author's;
 *   - a `building` row after a moderator re-trigger stores who re-fired it and when;
 *   - a `failed` approved row stores the build/deploy failure, which is the thing the
 *     History tab exists to explain.
 *
 * Reading the column for every row and filtering in the UI would ship the first two to
 * every collaborator's browser for no consumer.
 */
export function authorFailureDetail(row: {
  status: string;
  deployState: string | null;
  deployDetail: string | null;
}): string | null {
  // Through the one author-facing redaction too: an approved+failed row carries a build failure,
  // not a review preview's boot check, but nothing an author reads may skip it.
  return isAuthorFailure(row) ? redactDeployDetailForAuthor(row.deployDetail) : null;
}

/** An approved version whose build or deploy failed: the one row the failure fields describe. */
function isAuthorFailure(row: { status: string; deployState: string | null }): boolean {
  return row.status === 'approved' && row.deployState === 'failed';
}

/**
 * Whether the caller is offered the review conversation on a history entry: a decided request,
 * and the caller is the listing's current owner, which is who `reviewThreadDeveloperUserId`
 * puts on the thread for every request this history lists (each is for this listing, or its
 * first version under its slug and submitted by this owner).
 */
export function canConverseOnHistoryEntry(
  status: string,
  role: 'owner' | 'editor' | null | undefined
): boolean {
  return role === 'owner' && isDecidedReviewStatus(status);
}

/**
 * Every publish event for ONE listing the caller may act on, newest first.
 *
 * 🔴 AUTHORIZED THROUGH {@link resolveListingAccess}, the SAME resolver `/apps/mine`'s row
 * set and the authoring page both go through — not through `submittedByUserId`. Scoping
 * history to the submitter is the exact defect this consolidation exists to remove: a
 * collaborator submitted nothing, and an owner who acquired the app by transfer or by a
 * moderator claim did not submit its past either, so a submitter-scoped history would come
 * back empty for both of them on an app they can plainly edit.
 *
 * 🔴 SHADOW REVISIONS ARE FOLDED IN, NOT LISTED SEPARATELY. A listing-revision request
 * targets a hidden shadow (`AppListing.revisionOfId = <parent>`), so a query keyed on
 * `appListingId = <parent>` alone would miss every revision an author ever made. Both the
 * parent-keyed and the shadow-keyed branch are needed.
 */
export async function listListingHistory(opts: {
  appListingId: string;
  userId: number;
  isModerator?: boolean;
  limit?: number;
}): Promise<ListingHistoryEntry[]> {
  const limit = Math.min(Math.max(opts.limit ?? LISTING_HISTORY_LIMIT, 1), LISTING_HISTORY_LIMIT);
  const access = await resolveListingAccess(opts.appListingId, opts.userId);
  if (!access) throw new TRPCError({ code: 'NOT_FOUND', message: 'App listing not found' });
  if (!listingEditorRole(access.role, opts.isModerator)) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'You do not have access to this app' });
  }
  // The build-log excerpt is the author's alone (operator decision): only the app's own team.
  const onAppTeam = access.role === 'owner' || access.role === 'editor';
  // `resolveListingAccess` walks a shadow id to its parent, so this is always the PARENT.
  const listingId = access.seatListingId;
  const blockWhere = blockRequestWhereForListing(access);

  const [listingRequests, blockRequests] = await Promise.all([
    dbRead.appListingPublishRequest.findMany({
      where: {
        OR: [{ appListingId: listingId }, { appListing: { revisionOfId: listingId } }],
      },
      orderBy: { submittedAt: 'desc' },
      take: limit,
      select: {
        id: true,
        status: true,
        submittedAt: true,
        submittedByUserId: true,
        reviewedAt: true,
        rejectionReason: true,
        approvalNotes: true,
        changelog: true,
        reviewedBy: { select: reviewUserChipSelect },
      },
    }),
    blockWhere
      ? dbRead.appBlockPublishRequest.findMany({
          where: blockWhere,
          orderBy: { submittedAt: 'desc' },
          take: limit,
          select: {
            id: true,
            version: true,
            status: true,
            submittedAt: true,
            submittedByUserId: true,
            reviewedAt: true,
            rejectionReason: true,
            approvalNotes: true,
            deployState: true,
            deployDetail: true,
            deployUpdatedAt: true,
            fileSummary: true,
            reviewedBy: { select: reviewUserChipSelect },
          },
        })
      : Promise.resolve([]),
  ]);

  // Best-effort and AFTER the main reads: an empty map (no attempts yet, or the attempts
  // table not applied) leaves every entry on the text fallback.
  const failedVersions = blockRequests
    .filter((r: { status: string; deployState: string | null }) => isAuthorFailure(r))
    .map((r: { id: string; deployUpdatedAt: Date | null }) => ({
      id: r.id,
      deployUpdatedAt: r.deployUpdatedAt,
    }));
  const signalsById = await latestBuildAttemptSignals(failedVersions);

  const entries: ListingHistoryEntry[] = [
    ...listingRequests.map(
      (r: {
        id: string;
        status: string;
        submittedAt: Date;
        submittedByUserId: number;
        reviewedAt: Date | null;
        rejectionReason: string | null;
        approvalNotes: string | null;
        changelog: string | null;
        reviewedBy: ReviewerRow;
      }) => ({
        id: r.id,
        source: 'listing' as const,
        status: r.status,
        version: null,
        submittedAt: r.submittedAt,
        reviewedAt: r.reviewedAt,
        rejectionReason: r.rejectionReason,
        approvalNotes: r.approvalNotes,
        reviewer: decisionReviewer(r.status, r.reviewedBy),
        changelog: r.changelog,
        deployState: null,
        deployDetail: null,
        buildSignals: null,
        reviewBuild: null,
        deployUpdatedAt: null,
        canWithdraw: canWithdrawRequest(r.status, r.submittedByUserId, opts.userId),
        staffSubmission: null,
        canConverse: canConverseOnHistoryEntry(r.status, access.role),
        replacedBy: null,
      })
    ),
    ...blockRequests.map(
      (r: {
        id: string;
        version: string;
        status: string;
        submittedAt: Date;
        submittedByUserId: number;
        reviewedAt: Date | null;
        rejectionReason: string | null;
        approvalNotes: string | null;
        deployState: string | null;
        deployDetail: string | null;
        deployUpdatedAt: Date | null;
        fileSummary?: unknown;
        reviewedBy: ReviewerRow;
      }) => ({
        id: r.id,
        source: 'version' as const,
        status: r.status,
        version: r.version,
        submittedAt: r.submittedAt,
        reviewedAt: r.reviewedAt,
        rejectionReason: r.rejectionReason,
        approvalNotes: r.approvalNotes,
        reviewer: decisionReviewer(r.status, r.reviewedBy),
        changelog: null,
        deployState: r.deployState,
        deployDetail: authorFailureDetail(r),
        buildSignals: isAuthorFailure(r) ? signalsById.get(r.id) ?? null : null,
        // The excerpt only for the app's own team (owner or accepted seat); a moderator reading
        // this history with no seat gets the state and step, never the build log.
        reviewBuild: onAppTeam
          ? reviewBuildAuthorView(r)
          : withoutBuildExcerpt(reviewBuildAuthorView(r)),
        deployUpdatedAt: r.deployUpdatedAt,
        canWithdraw: canWithdrawRequest(r.status, r.submittedByUserId, opts.userId),
        staffSubmission: staffSubmissionOf(r.fileSummary),
        canConverse: canConverseOnHistoryEntry(r.status, access.role),
        replacedBy: r.status === 'withdrawn' ? replacedByOf(r.fileSummary) : null,
      })
    ),
  ];

  entries.sort((a, b) => {
    const diff = b.submittedAt.getTime() - a.submittedAt.getTime();
    // Ties are real (a reset-to-pending writes both tables in one transaction), so the id
    // tiebreak is what keeps the order stable across requests rather than nondeterministic.
    return diff !== 0 ? diff : a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
  });
  return entries.slice(0, limit);
}

/**
 * One submission whose LISTING NO LONGER EXISTS — rendered on `/apps/mine` as its own
 * submission-keyed group.
 */
export type OrphanedSubmission = {
  id: string;
  slug: string;
  version: string;
  status: string;
  submittedAt: Date;
  reviewedAt: Date | null;
  rejectionReason: string | null;
  approvalNotes: string | null;
  reviewer: DecisionReviewer | null;
  canWithdraw: boolean;
  /**
   * Whether the review conversation is offered: a decided request whose slug no listing holds.
   * A slug another user's listing now holds puts nobody on the thread's developer side
   * (`reviewThreadDeveloperUserId`), so the link would only answer "not found".
   */
  canConverse: boolean;
};

/** Display bound on the orphan group. It is a tail, not a browsable archive. */
export const ORPHANED_SUBMISSIONS_LIMIT = 25;

/**
 * How many rows the DB read scans before the ownership de-dup narrows them.
 *
 * 🔴 STRICTLY GREATER THAN THE DISPLAY CAP, because the de-dup runs in application code
 * AFTER the query and only removes rows — scanning exactly `ORPHANED_SUBMISSIONS_LIMIT`
 * returns a short page whenever any of them de-dup away.
 *
 * 🔴 THIS MAKES UNDER-RETURN 4× HARDER; IT DOES NOT CLOSE IT, and the earlier wording here
 * implied otherwise. A short page is still produced when ≥76 of the newest 100 null-FK
 * rows de-dup as owned AND non-owned rows exist past position 100 — reachable for a
 * developer with roughly 8 apps × 10 pre-approval rejections each. With no pagination and
 * no "showing 25 of N" affordance, that short page still reads as the whole truth. Closing
 * it properly means paginating or counting, which is out of scope here and recorded in the
 * follow-up issue.
 *
 * 🔴 AND RAISING IT IS CHEAPER THAN "an indexed pair" SUGGESTED. Neither
 * `app_block_publish_requests_my_submissions_idx` (`submittedByUserId, status`) nor
 * `…_app_history_idx` (`appBlockId, submittedAt DESC`) can serve
 * `ORDER BY submitted_at DESC` under `submitted_by_user_id = $1 AND app_block_id IS NULL`,
 * so Postgres top-N sorts the matching rows either way and 25 → 100 costs essentially
 * nothing. That makes the widening safer than the original note implied, not riskier.
 */
export const ORPHAN_SCAN_LIMIT = ORPHANED_SUBMISSIONS_LIMIT * 4;

/**
 * The caller's own first-version submissions that no APP-KEYED row can ever show them.
 *
 * 🔴 WHY A SECOND, SUBMITTER-SCOPED READ EXISTS AT ALL, in a PR whose whole point is that
 * submitter-scoping is the bug. Because for THIS population there is no app to key on. A
 * first version whose pre-approval DRAFT listing was DELETED leaves no row for `/apps/mine`
 * to hang the history off, while the request itself survives with its `slug`, `status`,
 * `rejection_reason` and `submitted_by_user_id` intact. Measured on production 2026-08-20:
 * **3 of 3 rejected** and **27 of 33 withdrawn** block requests were in exactly this state.
 * Submitter-scoping is not a policy choice here; it is the only identity left on the record.
 *
 * 🔴 THE REJECTED HALF OF THAT POPULATION STOPS GROWING (clawgate #302). `rejectRequest` no
 * longer runs `deleteOnsiteDraftListingForSlug`, so a NEWLY rejected first version keeps its
 * draft — its slug then resolves to a listing the caller owns, the de-dup below EXCLUDES it,
 * and it renders on the app-keyed table instead via {@link blockRequestWhereForListing}'s
 * null-FK slug branch (which matches it: `kind:'onsite'`, owner === submitter). That is a
 * strictly better home — it hangs off the listing they can now fix and re-submit.
 *
 * This function is NOT dead as a result, and must not be deleted on that reasoning: the 3
 * historically-rejected rows above have no listing to come back to, historically-WITHDRAWN first
 * versions deleted their draft (27 of 33, the larger half; since #12500 a withdraw keeps it), and
 * a mod `purgeListing` on an orphan draft, or an expired draft another user supersedes
 * (`draft-listing-reservation.ts`), creates a fresh one every time.
 *
 * 🔴 THE DELETION IS DELIBERATELY LEFT ALONE. `app_listings_slug_key` is an UNCONDITIONAL
 * UNIQUE index, so deleting the draft is the cleanest slug release available; a partial
 * unique index cannot back a Prisma `findUnique({ where: { slug } })`, which would mean
 * auditing every slug lookup in the repo and risking a discarded listing shadowing a live
 * one. Nothing is lost by the deletion — the record survives, it just had no reader. This
 * function is the reader. **No schema change, no migration.**
 *
 * 🔴 A REQUEST IS EXCLUDED WHEN ITS SLUG RESOLVES TO A LISTING THE CALLER OWNS, because
 * then the app-keyed table already shows it (via the null-FK slug branch in
 * {@link blockRequestWhereForListing}) and listing it twice would read as two submissions.
 * The exclusion is OWNERSHIP-scoped rather than mere existence: after a rejection the slug
 * can be taken by SOMEONE ELSE, and that stranger's listing must not swallow this user's
 * own record. Ownership is resolved with {@link canonicalOwnerWhereBranches} — the same
 * decomposition `resolveAccessibleListingIds` uses — so this cannot disagree with the set
 * the table renders. A seat-holder never reaches these rows: the read is submitter-scoped,
 * and whoever submitted a first version was its owner at the time.
 */
export async function listMyOrphanedSubmissions(opts: {
  userId: number;
}): Promise<OrphanedSubmission[]> {
  const rows = await dbRead.appBlockPublishRequest.findMany({
    // 🔴 `appBlockId: null` IS THE WHOLE POPULATION FILTER. A request that ever reached
    // approve carries its FK, so it is reachable from its app and is not an orphan. This
    // is the same NULL that made the population invisible in the first place — here it is
    // the thing being selected FOR rather than silently excluded.
    where: { submittedByUserId: opts.userId, appBlockId: null },
    orderBy: { submittedAt: 'desc' },
    // 🔴 SCAN WIDER THAN THE DISPLAY CAP, because the ownership de-dup below runs AFTER
    // this query and can only REMOVE rows. Taking the cap here would return fewer than the
    // cap while more orphans existed — an under-full page that reads as the whole truth,
    // on the one surface this population has.
    take: ORPHAN_SCAN_LIMIT,
    select: {
      id: true,
      slug: true,
      version: true,
      status: true,
      submittedAt: true,
      reviewedAt: true,
      rejectionReason: true,
      approvalNotes: true,
      reviewedBy: { select: reviewUserChipSelect },
    },
  });
  if (rows.length === 0) return [];

  const slugs = [...new Set(rows.map((r: { slug: string }) => r.slug))];
  const [ownedWithSlug, listedWithSlug] = await Promise.all([
    dbRead.appListing.findMany({
      where: {
        slug: { in: slugs },
        revisionOfId: null,
        OR: canonicalOwnerWhereBranches(opts.userId),
      },
      select: { slug: true },
    }),
    // Any owner: a slug someone else's listing holds closes the thread to this submitter.
    dbRead.appListing.findMany({
      where: { slug: { in: slugs }, revisionOfId: null },
      select: { slug: true },
    }),
  ]);
  const ownedSlugs = new Set(ownedWithSlug.map((l: { slug: string }) => l.slug));
  const listedSlugs = new Set(listedWithSlug.map((l: { slug: string }) => l.slug));

  return (
    rows
      .filter((r: { slug: string }) => !ownedSlugs.has(r.slug))
      // The display cap is applied HERE, after the de-dup — see {@link ORPHAN_SCAN_LIMIT}.
      .slice(0, ORPHANED_SUBMISSIONS_LIMIT)
      .map(
        (r: {
          id: string;
          slug: string;
          version: string;
          status: string;
          submittedAt: Date;
          reviewedAt: Date | null;
          rejectionReason: string | null;
          approvalNotes: string | null;
          reviewedBy: ReviewerRow;
        }) => ({
          id: r.id,
          slug: r.slug,
          version: r.version,
          status: r.status,
          submittedAt: r.submittedAt,
          reviewedAt: r.reviewedAt,
          rejectionReason: r.rejectionReason,
          approvalNotes: r.approvalNotes,
          reviewer: decisionReviewer(r.status, r.reviewedBy),
          // Always the submitter here, by construction — but routed through the SAME helper
          // the app-keyed entries use, so the pending-only half of the rule has one home.
          canWithdraw: canWithdrawRequest(r.status, opts.userId, opts.userId),
          canConverse: isDecidedReviewStatus(r.status) && !listedSlugs.has(r.slug),
        })
      )
  );
}
