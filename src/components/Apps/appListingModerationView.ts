/**
 * App Store Listings (W13) — P3b PR3 MODERATION VIEW MODEL (pure, React-free).
 *
 * The report-row → action-set + status → chip logic for the mod report queue +
 * the per-listing moderation-history view, extracted so the correctness gate lives
 * in the node `unit` project, mirroring `appListingReportView` / `appListingCardView`.
 *
 * No React, no Mantine imports — the color strings are plain Mantine color names
 * the component maps onto <Badge color=…>. This keeps the module pure + trivially
 * unit-testable.
 */
import { isAppReviewer } from '~/shared/utils/app-blocks-access';

/** The mod actions a report row can offer (a subset renders per row). */
export type ReportRowAction = 'delist' | 'relist' | 'claim' | 'purge' | 'resolve' | 'dismiss';

/** A pill descriptor: a human label + a Mantine color name. */
export type Chip = { label: string; color: string };

/**
 * The ordered set of actions to render for a report row, given the report's own
 * status AND its target listing's status.
 *
 *   - resolve / dismiss: only while the report is `pending` (a closed report can't
 *     be re-closed).
 *   - delist: only while the listing is `approved` (delist is approved→removed).
 *   - relist: only while the listing is `removed` (relist is removed→approved).
 *   - claim: on either a live (`approved`) OR a delisted (`removed`) listing — a
 *     mod-verified owner may reclaim either. The report queue only lists OFF-SITE
 *     reports (the report table is offsite-only), so the service's kind guard is
 *     implicitly satisfied here (no kind input needed at the view-model layer).
 *   - purge: only once the listing is `removed` — a mod delists first, THEN purges;
 *     this keeps the destructive hard-delete off a still-live approved listing in
 *     the queue UI (the service itself allows purge on any status, but the queue
 *     nudges the delist→purge order).
 *
 * `listingStatus` may be null (the listing was purged out from under an
 * already-closed report — defensive; cascade normally removes the report) → no
 * listing-level actions.
 */
export function reportRowActions(input: {
  reportStatus: string;
  listingStatus: string | null | undefined;
}): ReportRowAction[] {
  const actions: ReportRowAction[] = [];
  const listingStatus = input.listingStatus ?? null;

  // 🔴 A DISMISSED report offers NOTHING. Dismissing is the decision "no action warranted";
  // offering Delist / Claim on that row invited acting on a report already judged unfounded.
  // The listing's lifecycle actions stay reachable where they belong — Manage listings.
  // (A RESOLVED report keeps them: resolution usually means the listing was acted on, and
  // undoing that — relist — starts from the same row.)
  if (input.reportStatus === 'dismissed') return actions;

  if (listingStatus === 'approved') {
    actions.push('delist');
    actions.push('claim');
  }
  if (listingStatus === 'removed') {
    actions.push('relist');
    actions.push('claim');
    actions.push('purge');
  }
  if (input.reportStatus === 'pending') {
    actions.push('resolve');
    actions.push('dismiss');
  }
  return actions;
}

/** Whether an action is the destructive one that must be confirmed before firing. */
export function isDestructiveAction(action: ReportRowAction): boolean {
  return action === 'purge';
}

const REPORT_STATUS_CHIPS: Record<string, Chip> = {
  pending: { label: 'Pending', color: 'yellow' },
  resolved: { label: 'Resolved', color: 'green' },
  dismissed: { label: 'Dismissed', color: 'gray' },
};

/** Chip for a report's lifecycle status (falls back to the raw value / gray). */
export function reportStatusChip(status: string): Chip {
  return REPORT_STATUS_CHIPS[status] ?? { label: status, color: 'gray' };
}

const LISTING_STATUS_CHIPS: Record<string, Chip> = {
  draft: { label: 'Draft', color: 'gray' },
  pending: { label: 'Pending', color: 'yellow' },
  approved: { label: 'Live', color: 'green' },
  rejected: { label: 'Rejected', color: 'gray' },
  removed: { label: 'Delisted', color: 'red' },
};

/** Chip for a listing's store status (falls back to the raw value / gray). */
export function listingStatusChip(status: string | null | undefined): Chip {
  if (!status) return { label: 'Gone', color: 'dark' };
  return LISTING_STATUS_CHIPS[status] ?? { label: status, color: 'gray' };
}

const MOD_ACTION_CHIPS: Record<string, Chip> = {
  delist: { label: 'Delisted', color: 'red' },
  relist: { label: 'Relisted', color: 'green' },
  purge: { label: 'Purged', color: 'dark' },
  claim: { label: 'Ownership claimed', color: 'blue' },
  'report-resolve': { label: 'Report resolved', color: 'green' },
  'report-dismiss': { label: 'Report dismissed', color: 'gray' },
  // W13 post-approval management (Phase 1) — surfaced in the OWNER moderation-history
  // view (and the mod one). `owner-*` are the author's own visibility toggles.
  'reset-to-pending': { label: 'Reset to pending', color: 'yellow' },
  'owner-unpublish': { label: 'Unpublished by you', color: 'gray' },
  'owner-republish': { label: 'Republished by you', color: 'green' },
  // 🔴 The one action that changed NO listing state — it records that a moderator sent
  // the owner a free-text message. The label must read correctly in BOTH views this map
  // serves: the mod queue (`OffsiteReviewQueue`) and the OWNER's own history
  // (`ownerListingModals`, via `listMyListingModerationEvents`). "Message from
  // moderation" is true from either side; "Messaged the owner" would be wrong in the
  // owner's own view, and every `owner-*` label above shows the map is already read
  // second-person there. Blue, matching `claim` — informational, not a takedown.
  'message-owner': { label: 'Message from moderation', color: 'blue' },
  // 🔴 THE LEVEL CHANGE, AND IT MUST READ CORRECTLY IN THE OWNER'S OWN HISTORY — which is
  // the whole point of the event. The fallback at the bottom of this function degrades an
  // unknown action to `{ label: action, color: 'gray' }`, so without this row an owner saw a
  // gray badge reading the literal kebab-case string `set-visibility`: the only such string
  // on that surface, and a poor signal for the one audit trail telling them a moderator
  // changed who can find their app. Phrased in the passive like `reset-to-pending` rather
  // than second-person like the `owner-*` rows, because a MODERATOR did this, not the owner.
  // Blue, matching `claim`/`message-owner` — informational, not a takedown.
  'set-visibility': { label: 'Store visibility changed', color: 'blue' },
  'rating-change': { label: 'Content rating changed', color: 'blue' },
  // App Blocks per-user STORAGE takedown — a moderator removed one USER's stored
  // rows from this app. 🔴 MOD-VIEW ONLY in practice: unlike every other entry
  // here, this action is withheld from the owner's own history
  // (`OWNER_HIDDEN_MODERATION_ACTIONS` in offsite-moderation.service.ts), because
  // it is an act against a third party whose `reason` is not the owner's to read.
  // The label is therefore written for the MOD queue and names whose data moved —
  // "User storage purged", not the second-person voice the `owner-*` labels use.
  'purge-user-storage': { label: 'User storage purged', color: 'red' },
  // Document-store takedowns of one user-authored shared document; mod-view only, like
  // `purge-user-storage` (`OWNER_HIDDEN_MODERATION_ACTIONS`).
  'storage-doc-hide': { label: 'Stored document hidden', color: 'orange' },
  'storage-doc-unhide': { label: 'Stored document unhidden', color: 'blue' },
  'storage-doc-delete': { label: 'Stored document deleted', color: 'red' },
  'storage-doc-dismiss': { label: 'Stored document reports dismissed', color: 'blue' },
  'storage-doc-release': { label: 'Stored document key released', color: 'blue' },
  // Document-store data migration of one collection; mod-view only (`OWNER_HIDDEN_MODERATION_ACTIONS`).
  'storage-mark-migration': { label: 'Stored marks migrated', color: 'blue' },
  'storage-collection-purge': { label: 'Stored collection purged', color: 'red' },
  'moderator-edit': { label: 'Edited by a moderator', color: 'blue' },
  'set-official': { label: 'Official mark changed', color: 'blue' },
  // The offline-access cut after a takedown of a connect listing; mod-view only
  // (`OWNER_HIDDEN_MODERATION_ACTIONS`). A failed one carries a "Retry cut" button.
  'offline-cut': { label: 'Offline access cut', color: 'gray' },
  'offline-cut-failed': { label: 'Offline access cut failed', color: 'orange' },
};

/**
 * The `offline-cut-failed` event a moderator may retry from the history, or null.
 *
 * Only the NEWEST cut event (either outcome) of the listing qualifies, and only when it is a
 * failure: once a later cut succeeded, or a later one failed, the older failure is history.
 * `events` is the history as the server returns it, newest first. The server re-checks every
 * precondition on retry; this only decides where the button is drawn.
 */
export function retryableOfflineCutEventId(
  events: ReadonlyArray<{ id: string; action: string }>
): string | null {
  const latest = events.find(
    (e) => e.action === 'offline-cut' || e.action === 'offline-cut-failed'
  );
  return latest?.action === 'offline-cut-failed' ? latest.id : null;
}

/** The listing a moderation-history entry point opens. `slug` is display only. */
export type ModerationHistoryTarget = { appListingId: string; slug: string };

/**
 * The moderation history a viewer may open for a listing, or null when the entry point must not
 * be drawn. MOD-ONLY: the history read is `moderatorProcedure`, so offering it to anyone else is
 * a button that can only fail. Both surfaces that draw a "History" entry (the reports queue and
 * the /apps/review table) draw it from this one predicate.
 *
 * NOT behind the offline-grant flag: the history (delists, reports, messages...) is useful to a
 * moderator on its own. What the flag gates is what the history CONTAINS — cut rows and their
 * "Retry cut" button only exist while it is on.
 */
export function moderationHistoryTarget(
  viewer: { isModerator?: boolean | null } | null | undefined,
  listing: { appListingId?: string | null; slug?: string | null }
): ModerationHistoryTarget | null {
  if (!isAppReviewer(viewer)) return null;
  if (!listing.appListingId) return null;
  return { appListingId: listing.appListingId, slug: listing.slug ?? '' };
}

/** What the takedown warning toast says, and whose history its button opens. */
export type OfflineCutFailureNotice = {
  title: string;
  message: string;
  historyFor: ModerationHistoryTarget;
};

/**
 * The warning to show after a takedown whose offline-access cut was attempted and failed, or null.
 * `result` is the `delistListing` mutation result (typed `unknown` so every caller can pass its
 * own inferred type); `listing` is the listing that call took down. Absent `offlineCut` (the flag
 * off, or nothing to cut) shows nothing.
 *
 * `historyFor` is the RESULT's `appListingId` when it carries one — the id the server says it
 * took down — and the caller's listing otherwise, so the toast's button can only open the history
 * of the listing whose cut failed.
 */
export function offlineCutFailureNotice(
  result: unknown,
  listing: ModerationHistoryTarget
): OfflineCutFailureNotice | null {
  if (!result || typeof result !== 'object') return null;
  const r = result as { offlineCut?: { outcome?: unknown }; appListingId?: unknown };
  if (r.offlineCut?.outcome !== 'failed') return null;
  const appListingId =
    typeof r.appListingId === 'string' && r.appListingId ? r.appListingId : listing.appListingId;
  return {
    title: 'Offline access not cut',
    message:
      "The listing is down, but the app's offline access could not be cut, so its users may stay signed in. Open its moderation history to retry.",
    historyFor: {
      appListingId,
      slug: appListingId === listing.appListingId ? listing.slug : '',
    },
  };
}

/** Chip for a moderation-event action, for the per-listing history view. */
export function moderationActionChip(action: string): Chip {
  return MOD_ACTION_CHIPS[action] ?? { label: action, color: 'gray' };
}

/** Human label for a report-row action button. */
export function reportActionLabel(action: ReportRowAction): string {
  switch (action) {
    case 'delist':
      return 'Delist';
    case 'relist':
      return 'Relist';
    case 'claim':
      return 'Claim';
    case 'purge':
      return 'Purge';
    case 'resolve':
      return 'Resolve';
    case 'dismiss':
      return 'Dismiss';
  }
}
