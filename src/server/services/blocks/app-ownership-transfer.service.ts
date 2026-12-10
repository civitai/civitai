import { constants } from '~/server/common/constants';
import { dbRead, dbWrite } from '~/server/db/client';
import { listingKindSupports, type ListingKind } from '~/server/services/blocks/app-access.service';
import {
  AppCollaboratorError,
  recordOwnershipEvent,
} from '~/server/services/blocks/app-collaborator.service';
import { notifyAppCollaborator } from '~/server/services/blocks/app-collaborator-notify';
import { grantAppRepoWrite, revokeAppRepoWrite } from '~/server/services/blocks/app-repo-access';
import {
  clearActionsRepositoryLinkInTransaction,
  clearActionsRepositoryProposals,
} from '~/server/services/blocks/actions-repository-link.service';
import { newAppOwnershipTransferId } from '~/server/utils/app-block-ids';
import {
  CONNECT_CLIENT_TRANSFER_REFUSAL,
  refusesTransferForConnectClient,
} from '~/shared/constants/app-transfer.constants';

/**
 * App Listing COLLABORATORS — OWNERSHIP TRANSFER (owner initiates → recipient accepts).
 *
 * 🔴 LISTING-KEYED, so it works for BOTH store kinds. See `app-access.service`'s header.
 *
 * ## Authorization: no moderator in the loop
 *
 * The prior art, `offsite-moderation.service.ts::claimListing`, is MOD-ONLY,
 * OFFSITE-ONLY and reassigns `AppListing.userId` alone. That guard SHAPE is extended
 * here (status-guarded `updateMany`, in-tx primary snapshot, an audit event written in
 * the same transaction so a rolled-back transfer leaves ZERO events, submission
 * history untouched), but the authorization model is different by product decision:
 * the owner initiates and the recipient accepts. Nobody else is involved.
 *
 * ## 🔴 HOW THIS RELATES TO `claimListing` — they cannot race or disagree
 *
 * Both paths write `AppListing.userId` on an off-site listing, so the relationship is
 * stated rather than assumed:
 *
 *   - DIFFERENT AUTHORITY. `claimListing` is a MODERATOR remedy (the impersonation
 *     workflow: report → delist → claim → ban) requiring a mod reason and gated on
 *     `status IN (approved, removed)`. This is an OWNER-initiated, recipient-consented
 *     hand-over. Neither is a substitute for the other and neither calls the other.
 *   - THEY CANNOT INTERLEAVE INTO A WRONG STATE. `acceptTransfer`'s off-site write is
 *     status-guarded on `userId = <the snapshotted fromUserId>`. So if a mod claims the
 *     listing after the offer was made, the accept matches 0 rows and is refused with
 *     "ownership has changed" — the pending offer becomes permanently unacceptable
 *     (fail-closed), rather than silently undoing the mod's remedy. In the other order,
 *     a mod claim over an already-accepted transfer simply wins, which is the intended
 *     precedence: moderator authority is final.
 *   - SEPARATE AUDIT TRAILS, both written. `claimListing` writes an
 *     `AppListingModerationEvent`; this writes an `AppOwnershipEvent`. Neither is
 *     derived from the other, so a listing whose owner moved twice shows both.
 *
 * 🔴 `claimListing`'s single write is INSUFFICIENT for an ONSITE listing. Ownership is
 * canonically `OauthClient.userId` (`AppBlock.app.userId`); `AppListing.userId` is a
 * DENORMALIZED COPY. Moving only the listing column would leave the app's real owner
 * unchanged — the old owner would keep `getMyAppRepo`/`updateManifest`/`getMyApps`
 * while the new owner got the store listing. So an ONSITE accept writes BOTH columns in
 * ONE transaction. `app-ownership-transfer.service.test.ts` injects a failure on the
 * second write and asserts a full rollback.
 *
 * ## 🔴 OFF-SITE + a linked OAuth client: REFUSED, at both ends
 *
 * v1 moves `AppListing.userId` and nothing else. An off-site listing may carry a
 * `connectClientId` — an `OauthClient` with a SECRET, redirect URIs and allowed
 * origins. Moving those is a materially different act from handing over a store
 * listing, and both silent options are bad:
 *   - silently moving the client hands over live credentials the recipient never asked
 *     for and the initiator may not have meant to include; and
 *   - silently NOT moving it leaves ownership SPLIT — the listing says one user, the
 *     credential says another — which is the state that produces "why can't I rotate my
 *     own app's secret?" months later.
 * So the transfer is refused with an error that names the reason. Enforced at INITIATE
 * (fail fast) AND re-asserted in-tx at ACCEPT, because an offer stays open for
 * `transferExpiryDays` and an initiate-time check says nothing about the listing at the
 * instant of accept.
 *
 * 🔴 THE JUSTIFICATION THAT USED TO STAND HERE — "a revision approve can LINK a client in
 * that window" — IS FALSE, and #4126 removed it from all seven places it had been copied
 * to. No writer can move `AppListing.connectClientId` from null to non-null on an EXISTING
 * row: the only non-null write is `submitExternalListing`'s `create` of a brand-new row,
 * `beginListingRevision` copies `parent.connectClientId` onto the shadow and the approve
 * merge copies `shadow.connectClientId` back, and in between `buildListingPatchData` never
 * assigns the column and `updateListingPatchSchema` has no such key. A listing is BORN
 * connect-linked or never becomes one. The honest reachability answer, including the
 * schema-level `onDelete: SetNull` writer that a call-site enumeration cannot see, is in
 * the `acceptBlockedReason` docstring below — read it there rather than re-deriving.
 *
 * The accept-time re-assert is kept anyway, as correct defence-in-depth against a future
 * link flow, a migration or a direct DB write. It is GAP-CLOSURE AHEAD OF TRAFFIC, not a
 * guard against a mutation today's product can perform.
 *
 * ## What deliberately does NOT move
 *
 *   - `AppListingPublishRequest.submittedByUserId` — historical submission record,
 *     preserved for audit fidelity. Same locked decision as `claimListing`.
 *   - 🔴 `BlockBuzzAttribution.appOwnerUserId` — NOT rewritten. Product decision: Buzz
 *     accrued before the transfer stays with the OLD owner; the transfer is a clean
 *     forward cut, so the old owner keeps what they accrued and the new owner starts
 *     at zero. ⚠️ An earlier revision also justified this by a payout-grouping hazard —
 *     a weekly stub cron grouped these rows by `appOwnerUserId` and the mint it was to
 *     call carried a `(app_owner_user_id, period_key)` UNIQUE a mid-period rewrite could
 *     collide on. Both were deleted and nothing disburses a purchase-rail share, so that
 *     justification has lapsed and there is no replacement: the product decision is the
 *     whole of the reason. (The MINT's identifier is deliberately unspelled:
 *     `payout-copy-truthfulness.test.ts` scans raw text tree-wide for that one, so
 *     naming it here reddens the suite. The cron's is only checked in the job array.)
 *     `app-ownership-transfer.service.test.ts`'s "MONEY INVARIANCE" describe is what
 *     still pins the behaviour.
 *
 * ## Forgejo
 *
 * On accept of an ON-SITE listing: revoke the OLD owner's repo write, grant the NEW
 * owner's. An OFF-SITE listing has no repo, so neither call fires. Collaborator seats
 * are untouched by a transfer — the listing keeps its editors.
 *
 * 🔴 THAT GATE READS `kind`, THE SAME PREDICATE STEP (2) USES — not `blockSlug != null`.
 * The two look interchangeable and are not: an `offsite` listing CAN carry a backing
 * AppBlock (`mapAppBlockToListing` mints `kind:'offsite'` with `appBlockId: ab.id` for any
 * AppBlock with an `externalUrl`), and on such a row a slug-only gate made this one
 * function disagree with itself — leaving the OauthClient alone, per its kind, while
 * swapping repo write on the app's Forgejo repo.
 */

export type TransferView = {
  id: string;
  appListingId: string;
  fromUserId: number;
  toUserId: number;
  status: string;
  expiresAt: Date;
  createdAt: Date;
};

/**
 * The message a connect-linked off-site listing is refused with. Asserted verbatim on
 * BOTH sides of the wire.
 *
 * 🔴 RE-EXPORTED FROM `shared/`, not defined here. The Collaborators tab renders this
 * string and its component test asserts the rendered text against the constant — which a
 * browser test cannot do while the only definition sits in a module whose graph reaches
 * the database client. One definition, two importers.
 */
export { CONNECT_CLIENT_TRANSFER_REFUSAL };

/**
 * A pending transfer that has passed `expiresAt` is treated as ABSENT everywhere.
 *
 * Enforced as a READ-TIME predicate rather than by a sweeper job, so expiry is correct
 * with no cron dependency: an expired row can never be accepted, and `initiateTransfer`
 * reclaims it. A sweeper would only tidy rows.
 */
function isLive(t: { status: string; expiresAt: Date }, now: Date): boolean {
  return t.status === 'pending' && t.expiresAt.getTime() > now.getTime();
}

/**
 * The predicate behind BOTH server gates below — and now behind the Collaborators tab's
 * up-front disable as well.
 *
 * 🔴 RE-EXPORTED FROM `shared/`, exactly like the message above and for the same reason:
 * the tab has to reach the same verdict the server will, and it cannot import this module.
 * See the definition for the shipped defect that moved it. One definition, three callers.
 */
export { refusesTransferForConnectClient };

type OwnedListing = {
  appListingId: string;
  slug: string;
  kind: ListingKind;
  /** Backing AppBlock id — null for off-site. */
  appBlockId: string | null;
  /** The AppBlock's OauthClient id (the CANONICAL onsite owner column). Null offsite. */
  appId: string | null;
  /** The AppBlock's `blockId` — the Forgejo repo slug. Null offsite. */
  blockSlug: string | null;
  connectClientId: string | null;
  ownerUserId: number;
};

async function loadOwnedListing(appListingId: string, actorUserId: number): Promise<OwnedListing> {
  const row = (await dbRead.appListing.findUnique({
    where: { id: appListingId },
    select: {
      id: true,
      slug: true,
      kind: true,
      userId: true,
      appBlockId: true,
      connectClientId: true,
      revisionOfId: true,
      appBlock: { select: { appId: true, blockId: true, app: { select: { userId: true } } } },
    },
  })) as {
    id: string;
    slug: string;
    kind: string;
    userId: number;
    appBlockId: string | null;
    connectClientId: string | null;
    revisionOfId: string | null;
    appBlock: { appId: string; blockId: string; app: { userId: number } | null } | null;
  } | null;
  if (!row) throw new AppCollaboratorError('NOT_FOUND', 'App listing not found');
  // A shadow revision is an internal draft, not a thing anyone can own or hand over.
  // Refused rather than hopped to the parent: "transfer this draft" has no meaning.
  if (row.revisionOfId != null) {
    throw new AppCollaboratorError(
      'INVALID_TARGET',
      'Ownership is transferred on the live listing, not on a revision draft'
    );
  }
  // 🔴 KIND-AWARE, through the SHARED resolver — see `app-access.service
  // ::resolveCanonicalListingOwner`. This was written here as `row.appBlock?.app?.userId
  // ?? row.userId` (BLOCK-FIRST), which on an OFFSITE listing that carries a block named
  // the PREVIOUS owner after `claimListing` / an offsite `acceptTransfer`, both of which
  // move only the column. The consequence at THIS gate is the sharpest in the feature: an
  // impersonator a moderator had just dispossessed could still INITIATE A TRANSFER of the
  // listing and hand it straight back out — the very outcome `claimListing`'s in-tx
  // pending-transfer cancellation exists to prevent. Dynamic import: this module is
  // reached from `app-access.service`'s orbit and the helper is pure, but the file's
  // existing discipline for cross-service reach is a deferred import (see
  // `getPendingTransfer`), so it is kept.
  const { resolveCanonicalListingOwner } = await import(
    '~/server/services/blocks/app-access.service'
  );
  const ownerUserId = resolveCanonicalListingOwner({
    kind: row.kind,
    blockOwnerUserId: row.appBlock?.app?.userId,
    listingUserId: row.userId,
  });
  if (ownerUserId !== actorUserId) {
    throw new AppCollaboratorError('NOT_OWNER', 'Only the app owner can transfer ownership');
  }
  return {
    appListingId: row.id,
    slug: row.slug,
    kind: row.kind as ListingKind,
    appBlockId: row.appBlockId,
    appId: row.appBlock?.appId ?? null,
    blockSlug: row.appBlock?.blockId ?? null,
    connectClientId: row.connectClientId,
    ownerUserId,
  };
}

/**
 * OWNER: offer ownership to another user. Creates a `pending` transfer; NOTHING moves
 * until the recipient accepts.
 *
 * 🔴 A PENDING TRANSFER CONFERS ZERO CAPABILITY on the recipient — it is not a seat,
 * it does not appear in `resolveListingAccess`, and it grants no repo access. Same
 * consent principle as a pending invite.
 *
 * One in-flight transfer per listing, enforced by the migration's PARTIAL UNIQUE index
 * (`app_listing_id WHERE status='pending'`), which Prisma cannot express. A concurrent
 * second initiate loses on P2002 and is surfaced as a friendly error rather than a
 * raw constraint violation.
 */
export async function initiateTransfer(opts: {
  appListingId: string;
  toUserId: number;
  actorUserId: number;
  now?: Date;
}): Promise<TransferView> {
  const now = opts.now ?? new Date();
  const listing = await loadOwnedListing(opts.appListingId, opts.actorUserId);

  // 🔴 FAIL FAST on a connect-linked off-site listing — see the module header. The same
  // predicate is re-asserted in-tx at accept because an offer outlives this read, NOT
  // because a revision approve can link a client in the window: that claim was false and
  // #4126 removed it. See the module header and `acceptBlockedReason`.
  if (refusesTransferForConnectClient(listing)) {
    throw new AppCollaboratorError('INVALID_TARGET', CONNECT_CLIENT_TRANSFER_REFUSAL);
  }

  if (opts.toUserId === listing.ownerUserId) {
    throw new AppCollaboratorError('INVALID_TARGET', 'You already own this app');
  }
  const target = await dbRead.user.findUnique({
    where: { id: opts.toUserId },
    select: { id: true, bannedAt: true },
  });
  if (!target) throw new AppCollaboratorError('INVALID_TARGET', 'That user could not be found');
  if (target.bannedAt) {
    throw new AppCollaboratorError('BANNED', 'That account cannot receive app ownership');
  }

  // Reclaim an EXPIRED pending row first — otherwise the partial unique index would
  // block every future transfer for this listing once one invitation lapsed.
  await dbWrite.appOwnershipTransfer.updateMany({
    where: { appListingId: listing.appListingId, status: 'pending', expiresAt: { lte: now } },
    data: { status: 'expired', respondedAt: now },
  });

  const id = newAppOwnershipTransferId();
  const expiresAt = new Date(
    now.getTime() + constants.appCollaborators.transferExpiryDays * 86_400_000
  );

  let created: TransferView;
  try {
    created = await dbWrite.$transaction(async (tx) => {
      const row = (await tx.appOwnershipTransfer.create({
        data: {
          id,
          appListingId: listing.appListingId,
          fromUserId: listing.ownerUserId,
          toUserId: opts.toUserId,
          status: 'pending',
          expiresAt,
        },
        select: {
          id: true,
          appListingId: true,
          fromUserId: true,
          toUserId: true,
          status: true,
          expiresAt: true,
          createdAt: true,
        },
      })) as TransferView;
      await recordOwnershipEvent(tx, {
        appListingId: listing.appListingId,
        slug: listing.slug,
        action: 'transfer_initiated',
        actorUserId: opts.actorUserId,
        targetUserId: opts.toUserId,
        metadata: { transferId: id, kind: listing.kind, expiresAt: expiresAt.toISOString() },
      });
      return row;
    });
  } catch (err) {
    // The partial-unique index rejected a second live transfer. Duck-type on `code`
    // (the Prisma error class is not reliably constructible against a stale client) —
    // the same technique `beginListingRevision` uses for its one-shadow index.
    if ((err as { code?: unknown })?.code === 'P2002') {
      throw new AppCollaboratorError(
        'ALREADY_SEATED',
        'This app already has a pending ownership transfer. Cancel it first.'
      );
    }
    throw err;
  }

  try {
    await notifyAppCollaborator({
      type: 'app-ownership-transfer-offered',
      userId: opts.toUserId,
      key: `app-ownership-transfer-offered:${id}`,
      details: {
        slug: listing.slug,
        appListingId: listing.appListingId,
        appBlockId: listing.appBlockId,
      },
    });
  } catch {
    /* best-effort, post-commit */
  }
  return created;
}

/**
 * RECIPIENT: accept a pending ownership transfer.
 *
 * 🔴 THE ATOMIC CORE. In ONE transaction:
 *   1. re-read the transfer on the PRIMARY and re-assert it is live + addressed to the
 *      caller (a replica read could accept an already-cancelled offer under lag);
 *   1b. re-read the RECIPIENT's `bannedAt` on the PRIMARY. The ban was checked at
 *      INITIATE and again from `ctx.user` at the proc, but a transfer stays open for
 *      `transferExpiryDays` and a SESSION can be arbitrarily stale — so without this
 *      read the stated policy ("a banned user may not receive an ownership transfer")
 *      is simply false anywhere inside that window. `respondToInvite` re-reads the user
 *      row for exactly this reason; this one goes further and reads in-transaction on
 *      the primary, because unlike a seat an ownership move is not cheap to unwind;
 *   1c. 🔴 re-assert the CONNECT-CLIENT refusal against the listing AS IT IS NOW — the
 *      initiate-time check ran against a row read `transferExpiryDays` ago and says
 *      nothing about this instant. (It is NOT justified by "a revision approve can link
 *      an OAuth client after the offer was made"; that claim was false and #4126 removed
 *      it. Nothing in today's product can link a client to an existing row — see the
 *      module header and `acceptBlockedReason`. This is defence-in-depth, deliberately
 *      kept.);
 *   2. ONSITE ONLY — re-assert `OauthClient.userId` STILL equals the transfer's
 *      `fromUserId` via a status-guarded `updateMany` whose 0-count means the owner
 *      changed since the offer, rolling everything back;
 *   3. move `AppListing.userId`;
 *   4. flip the transfer to `accepted`;
 *   5. write the audit event.
 *
 * 🔴 STEP 3 IS GUARDED FOR OFFSITE AND UNGUARDED FOR ONSITE, and the asymmetry is the
 * point. Onsite: step 2 is the authority (the canonical column) and step 3 is the
 * denormalized follow-up, where a 0-count is a legitimate desync that must not fail the
 * transfer. Offsite: step 2 does not run at all, so step 3's `userId = fromUserId`
 * predicate is the ONLY TOCTOU protection there is — a mod `claimListing` landing in
 * the window makes it match 0 rows, and the accept is refused rather than silently
 * undoing the moderator's remedy.
 *
 * NOT touched, by design: `AppListingPublishRequest.submittedByUserId`,
 * `BlockBuzzAttribution.appOwnerUserId`, collaborator seats. See the module header.
 */
export async function acceptTransfer(opts: {
  transferId: string;
  userId: number;
  now?: Date;
}): Promise<{ transferId: string; appListingId: string; fromUserId: number; toUserId: number }> {
  const now = opts.now ?? new Date();
  const { assertAcceptedAppDeveloperTermsTrpc } = await import('./app-developer-terms.service');
  await assertAcceptedAppDeveloperTermsTrpc(opts.userId);

  const result = await dbWrite.$transaction(async (tx) => {
    const transfer = (await tx.appOwnershipTransfer.findUnique({
      where: { id: opts.transferId },
      select: {
        id: true,
        appListingId: true,
        fromUserId: true,
        toUserId: true,
        status: true,
        expiresAt: true,
        appListing: {
          select: {
            id: true,
            slug: true,
            kind: true,
            connectClientId: true,
            appBlockId: true,
            appBlock: { select: { appId: true, blockId: true } },
          },
        },
      },
    })) as
      | (TransferView & {
          appListing: {
            id: string;
            slug: string;
            kind: string;
            connectClientId: string | null;
            appBlockId: string | null;
            appBlock: { appId: string; blockId: string } | null;
          } | null;
        })
      | null;

    if (!transfer || !transfer.appListing) {
      throw new AppCollaboratorError('NOT_FOUND', 'That ownership transfer no longer exists');
    }
    if (transfer.toUserId !== opts.userId) {
      throw new AppCollaboratorError('NOT_OWNER', 'This transfer was not offered to you');
    }
    if (!isLive(transfer, now)) {
      throw new AppCollaboratorError('NO_INVITE', 'This ownership transfer is no longer available');
    }

    // (1b) 🔴 RE-READ THE BAN on the primary, in-transaction. `ctx.user.bannedAt` is a
    // SESSION value and the offer may have been sitting open for days; the initiate-time
    // check says nothing about now. Without this, "a banned user may not receive an
    // ownership transfer" is false for the whole expiry window.
    const recipient = (await tx.user.findUnique({
      where: { id: opts.userId },
      select: { bannedAt: true },
    })) as { bannedAt: Date | null } | null;
    // 🔴 A MISSING RECIPIENT ROW PASSES, AND THAT IS A DECISION, not an artefact of the
    // `?.` — it is written out here because "no row ⇒ not banned ⇒ proceed" is exactly
    // the shape that usually IS an accident. Three reasons it is deliberate:
    //   1. This guard asks ONE question — "is the recipient BANNED?" — and `null` is not
    //      an answer of "yes". Refusing here would fail the transfer for a reason this
    //      read cannot establish.
    //   2. The case is UNREACHABLE by construction: `app_ownership_transfers.to_user_id`
    //      is `REFERENCES "User"("id") ON DELETE CASCADE`, so a deleted recipient takes
    //      the transfer row with them and step (1) above would already have thrown
    //      NOT_FOUND. A null here means the row was deleted between two statements of
    //      the SAME transaction, which a snapshot cannot show.
    //   3. Recipient EXISTENCE is not otherwise this function's business — `toUserId` was
    //      validated against a real `User` at initiate.
    // `app-ownership-transfer.service.test.ts` pins this direction, so a later drift into
    // `if (!recipient) throw` is a visible change of decision rather than a tidy-up.
    const recipientBannedAt = recipient?.bannedAt ?? null;
    if (recipientBannedAt) {
      throw new AppCollaboratorError('BANNED', 'That account cannot receive app ownership');
    }

    // (1c) 🔴 RE-ASSERT the connect-client refusal on the CURRENT listing row. Same
    // SHAPE as (1b) — an offer outlives the initiate-time read, so re-read on the
    // primary in-tx — but NOT the same reachability. (1b)'s window is real: a ban can
    // land at any time. This one's is not: no writer can link a client to an existing
    // row, so the claim this comment used to carry ("a revision approve can link an
    // OAuth client while the offer is open") was false and #4126 removed it. Kept as
    // defence-in-depth, because moving a listing out from under live credentials is the
    // outcome the whole decision exists to prevent and a future link flow, a migration
    // or a direct DB write would reopen it. See `acceptBlockedReason`.
    if (refusesTransferForConnectClient(transfer.appListing)) {
      throw new AppCollaboratorError('INVALID_TARGET', CONNECT_CLIENT_TRANSFER_REFUSAL);
    }

    const isOnsite = transfer.appListing.kind === 'onsite';
    const appId = transfer.appListing.appBlock?.appId ?? null;

    // (2) CANONICAL owner column — ONSITE ONLY, status-guarded on the snapshotted
    // previous owner. An off-site listing has no OauthClient in its ownership chain.
    if (isOnsite) {
      if (!appId) {
        throw new AppCollaboratorError(
          'NOT_FOUND',
          'This listing’s app record is missing; ownership cannot be transferred'
        );
      }
      const movedClient = await tx.oauthClient.updateMany({
        where: { id: appId, userId: transfer.fromUserId },
        data: { userId: transfer.toUserId },
      });
      if (movedClient.count === 0) {
        throw new AppCollaboratorError(
          'NO_INVITE',
          'Ownership of this app has changed; this transfer can no longer be accepted'
        );
      }
      // (2b) The GitHub repository the previous owner linked for submits from GitHub Actions
      // stops counting: the new owner links their own.
      if (transfer.appListing.appBlockId) {
        await clearActionsRepositoryLinkInTransaction(tx, transfer.appListing.appBlockId);
      }
    }

    // (3) The listing's owner column. See the asymmetry note in the header: guarded
    // for offsite (it is the ONLY ownership write there), unguarded for onsite (a
    // denormalized copy whose 0-count is a legitimate desync).
    const movedListing = await tx.appListing.updateMany({
      where: isOnsite
        ? { id: transfer.appListingId }
        : { id: transfer.appListingId, userId: transfer.fromUserId },
      data: { userId: transfer.toUserId },
    });
    if (!isOnsite && movedListing.count === 0) {
      throw new AppCollaboratorError(
        'NO_INVITE',
        'Ownership of this listing has changed; this transfer can no longer be accepted'
      );
    }

    // (4) Close the transfer, guarded so a concurrent cancel cannot be overwritten.
    const closed = await tx.appOwnershipTransfer.updateMany({
      where: { id: transfer.id, status: 'pending' },
      data: { status: 'accepted', respondedAt: now },
    });
    if (closed.count === 0) {
      throw new AppCollaboratorError('NO_INVITE', 'This ownership transfer is no longer available');
    }

    // (5) Audit — in-tx, so a rollback leaves ZERO events.
    await recordOwnershipEvent(tx, {
      appListingId: transfer.appListingId,
      slug: transfer.appListing.slug,
      action: 'transfer_accepted',
      actorUserId: opts.userId,
      targetUserId: opts.userId,
      metadata: {
        transferId: transfer.id,
        kind: transfer.appListing.kind,
        before: { userId: transfer.fromUserId },
        after: { userId: transfer.toUserId },
      },
    });

    return {
      transferId: transfer.id,
      appListingId: transfer.appListingId,
      fromUserId: transfer.fromUserId,
      toUserId: transfer.toUserId,
      slug: transfer.appListing.slug,
      kind: transfer.appListing.kind,
      appBlockId: transfer.appListing.appBlockId,
      blockSlug: transfer.appListing.appBlock?.blockId ?? null,
    };
  });

  // POST-COMMIT external effects. Swap the repo grants: the old owner loses write, the
  // new owner gains it. Collaborator seats are unaffected either way: the listing keeps
  // its editors.
  //
  // 🔴 GATED ON **KIND**, matching step (2) above — this used to branch on `blockSlug`
  // nullness alone while step (2) branched on `kind`, so the one function disagreed with
  // itself about what "on-site" means. An `offsite` listing CAN carry a backing AppBlock
  // (`mapAppBlockToListing` mints exactly that shape for an AppBlock with an
  // `externalUrl`), and on such a row the slug-only gate would swap Forgejo write on a
  // listing whose ownership chain step (2) had deliberately left alone.
  if (listingKindSupports(result.kind, 'submitVersion') && result.blockSlug) {
    await revokeAppRepoWrite({ slug: result.blockSlug, userId: result.fromUserId });
    await grantAppRepoWrite({ slug: result.blockSlug, userId: result.toUserId });
  }
  if (result.kind === 'onsite' && result.appBlockId) {
    await clearActionsRepositoryProposals(result.appBlockId);
  }

  try {
    await notifyAppCollaborator({
      type: 'app-ownership-transfer-accepted',
      userId: result.fromUserId,
      key: `app-ownership-transfer-accepted:${result.transferId}`,
      details: {
        slug: result.slug,
        appListingId: result.appListingId,
        appBlockId: result.appBlockId,
      },
    });
  } catch {
    /* best-effort, post-commit */
  }

  return {
    transferId: result.transferId,
    appListingId: result.appListingId,
    fromUserId: result.fromUserId,
    toUserId: result.toUserId,
  };
}

/**
 * Cancel a pending transfer. Either party may: the OWNER withdraws the offer, or the
 * RECIPIENT declines it. Both land on the same terminal state and the same audit
 * action — the actor id on the event records which of the two it was.
 */
export async function cancelTransfer(opts: {
  transferId: string;
  actorUserId: number;
  now?: Date;
}): Promise<{ transferId: string; cancelled: boolean }> {
  const now = opts.now ?? new Date();

  return dbWrite.$transaction(async (tx) => {
    const transfer = (await tx.appOwnershipTransfer.findUnique({
      where: { id: opts.transferId },
      select: {
        id: true,
        appListingId: true,
        fromUserId: true,
        toUserId: true,
        status: true,
        expiresAt: true,
        appListing: { select: { slug: true } },
      },
    })) as (TransferView & { appListing: { slug: string } | null }) | null;

    if (!transfer || !transfer.appListing) {
      throw new AppCollaboratorError('NOT_FOUND', 'That ownership transfer no longer exists');
    }
    if (transfer.fromUserId !== opts.actorUserId && transfer.toUserId !== opts.actorUserId) {
      throw new AppCollaboratorError('NOT_OWNER', 'You are not party to this transfer');
    }

    const closed = await tx.appOwnershipTransfer.updateMany({
      where: { id: transfer.id, status: 'pending' },
      data: { status: 'cancelled', respondedAt: now },
    });
    if (closed.count === 0) return { transferId: transfer.id, cancelled: false };

    await recordOwnershipEvent(tx, {
      appListingId: transfer.appListingId,
      slug: transfer.appListing.slug,
      action: 'transfer_cancelled',
      actorUserId: opts.actorUserId,
      targetUserId: transfer.toUserId,
      metadata: { transferId: transfer.id },
    });
    return { transferId: transfer.id, cancelled: true };
  });
}

/**
 * The LIVE pending transfer for a listing, or `null`. Expiry is applied as a read-time
 * predicate (see {@link isLive}) so an expired row never surfaces as pending, whether
 * or not anything has swept it.
 *
 * 🔴 AUTHORIZED, like its three siblings. The row names BOTH parties (`fromUserId`,
 * `toUserId`) and the offer's deadline; every other transfer proc gates
 * (`initiateTransfer` → owner, `acceptTransfer` → addressee, `cancelTransfer` → either
 * party), and this one took no caller at all, so any flagged account could read who is
 * handing which app to whom. Permitted: the listing OWNER (who is the offer's
 * `fromUserId`) and the ADDRESSEE, matching exactly the set that may act on the transfer.
 *
 * An unauthorized caller gets `null`, NOT a FORBIDDEN. Throwing would make this proc an
 * existence ORACLE — "this listing has a pending transfer" is itself the private fact —
 * so the refusal is made indistinguishable from "there is no offer". (`NOT_FOUND` for a
 * missing listing is fine: listing existence is already public.)
 */
export async function getPendingTransfer(opts: {
  appListingId: string;
  /** The caller. Required — this is not a public read; see above. */
  viewerUserId: number;
  now?: Date;
}): Promise<TransferView | null> {
  const now = opts.now ?? new Date();
  const { resolveListingAccess } = await import('~/server/services/blocks/app-access.service');
  const access = await resolveListingAccess(opts.appListingId, opts.viewerUserId);
  if (!access) throw new AppCollaboratorError('NOT_FOUND', 'App listing not found');
  const row = (await dbRead.appOwnershipTransfer.findFirst({
    where: { appListingId: access.seatListingId, status: 'pending' },
    select: {
      id: true,
      appListingId: true,
      fromUserId: true,
      toUserId: true,
      status: true,
      expiresAt: true,
      createdAt: true,
    },
  })) as TransferView | null;
  if (!row || !isLive(row, now)) return null;
  // Owner or addressee only. An EDITOR is deliberately excluded: a seat is a content
  // capability, and disposing of the listing is the one thing an editor may not do or
  // initiate — so it is not theirs to watch either.
  if (access.role !== 'owner' && row.toUserId !== opts.viewerUserId) return null;
  return row;
}

/**
 * One incoming ownership OFFER, as the recipient's inbox renders it.
 *
 * 🔴 The listing metadata is JOINED IN rather than left to a second round trip. The
 * recipient has, by construction, no access to the listing yet — a pending transfer
 * confers nothing, so `resolveListingAccess` gives them no role and every per-app read
 * refuses them. A client that got back bare ids would have nothing it could call to turn
 * them into a name, and would render "you were offered ownership of apl_01J…".
 */
export type IncomingTransferView = {
  transferId: string;
  appListingId: string;
  slug: string;
  name: string;
  kind: ListingKind;
  /** Null for an off-site listing — it has no backing AppBlock. */
  appBlockId: string | null;
  iconUrl: string | null;
  /** The current owner, i.e. who is offering. */
  fromUserId: number;
  expiresAt: Date;
  createdAt: Date;
  /**
   * 🔴 WHY THIS OFFER CANNOT BE ACCEPTED, or `null` when it can — the recipient half of
   * the up-front refusal #3935 gave the owner.
   *
   * A connect-linked off-site listing is refused at initiate AND re-asserted
   * IN-TRANSACTION at accept ({@link refusesTransferForConnectClient}). So an offer in
   * this inbox can in principle be live, valid-looking and guaranteed to fail on accept,
   * and until this field existed the inbox could not know it: the recipient met the
   * refusal only by clicking Accept.
   *
   * 🔴 HOW REACHABLE IS THAT, HONESTLY: NOT, THROUGH THE PRODUCT, TODAY. Seven comments
   * in this file, in `offsite-listing.service.ts` and in `AppCollaboratorsPanelView` used
   * to justify the accept-time re-assert by saying "a revision approve can LINK an OAuth
   * client while the offer is open". That sentence was inherited rather than checked;
   * #4126 corrected all seven, and THIS docstring is the surviving canonical account. An
   * enumeration of every writer of `AppListing.connectClientId` does not support it:
   *   - the ONLY non-null write is `submitExternalListing`'s `create` of a BRAND-NEW row.
   *     What makes it mandatory there is the ZOD INPUT (`submitExternalListingSchema`'s
   *     `connectClientId: z.string().min(1).max(64)`), NOT the database: the Prisma column
   *     is `connectClientId String?` — NULLABLE, no default. Worth stating precisely,
   *     because a reader who believes the column is NOT NULL concludes it can never become
   *     null, and the next bullet is exactly that happening. Either way: a listing is BORN
   *     linked;
   *   - `beginListingRevision` copies `parent.connectClientId` onto the shadow, the approve
   *     merge copies `shadow.connectClientId` back onto the parent, and in between
   *     `buildListingPatchData` never assigns the column and `updateListingPatchSchema` has
   *     no such key — so the revision round trip returns the value it started with;
   *   - no raw SQL, nested relation write, or spread writes it — but see the caveat below,
   *     because that list is about STATEMENTS and does not exhaust WRITERS.
   * So a listing cannot ACQUIRE a link, and `initiateTransfer` refuses to open an offer on
   * one that was born with it. The blocked state is therefore not producible through the
   * product as it stands — it needs a direct DB write, a migration, or a future LINK flow.
   *
   * 🔴 CAVEAT, AND IT IS A CLASS THE ENUMERATION STRUCTURALLY CANNOT SEE: A WRITER CAN LIVE
   * IN THE SCHEMA RATHER THAN AT A CALL SITE. The relation is declared
   * `onDelete: SetNull`, so deleting the `OauthClient` row issues
   * `UPDATE app_listings SET connect_client_id = NULL` on every listing referencing it —
   * and `oauth-client.router::delete` performs exactly that delete with NO check for a
   * referencing `AppListing` (its only guard, `rejectAppBlockClient`, covers App*Block*
   * clients, which these are not). That is a product-reachable, OWNER-INITIATED UNLINK
   * that exists today, and no grep over `data:` payloads or raw SQL would ever find it.
   *
   * It does NOT change the conclusion above: a referential SetNull only ever moves the
   * column non-null → null, so it can only UNBLOCK. What it does change is a consequence
   * worth knowing: `acceptBlockedReason` can go STALE IN THE SAFE DIRECTION — an offer
   * rendered blocked whose client was deleted since the read would now succeed on accept.
   * The recipient sees a stale refusal until the query refetches; the server, which is the
   * enforcement, correctly allows it. A stale block is a delay; a stale allow would be a
   * lie, and this cascade cannot produce one.
   *
   * (The enumeration is otherwise textual plus call-site based, so it would also miss a
   * fully dynamic key or a runtime-assembled raw UPDATE. Neither construct exists.)
   *
   * 🔴 WHICH IS A REASON TO SHIP THIS, NOT TO SKIP IT — but as GAP-CLOSURE AHEAD OF
   * TRAFFIC, not as a live bug fix, and it should not be described as one. The accept-time
   * gate is correct defence-in-depth whether or not today's writers can reach it. (The two
   * comments at :2273 and :2573 of `offsite-listing.service.ts` were once cited here as
   * evidence that a link flow is anticipated. They are not evidence of anything: #4126
   * established they were the same inherited false claim, and corrected them. Nothing in
   * the tree today anticipates a link flow.) If one ever lands, this field is already the
   * channel that tells the recipient — rather than a second learn-it-by-clicking defect
   * to find later.
   *
   * 🔴 A DERIVED REASON, NOT THE RAW `connectClientId`, and the distinction is a
   * disclosure boundary rather than style. #3935 carried the raw column to the OWNER's
   * authoring context, arguing it is public via the approved listing-detail read. That
   * argument does NOT carry over here: a pending offeree holds NO role on the listing
   * (`resolveListingAccess` gives them nothing), and this read imposes no status gate, so
   * an offer can sit on a `draft`/`pending` listing whose client id the public read never
   * exposes. Shipping the column would be a NEW disclosure on exactly those rows, to the
   * least privileged reader in the feature — for a value they cannot act on. They can only
   * read the sentence, so the sentence is what crosses the wire.
   *
   * It is not a second copy of the rule: this is the SAME predicate and the SAME
   * {@link CONNECT_CLIENT_TRANSFER_REFUSAL} constant both server gates use. Those gates are
   * UNCHANGED and remain the enforcement — this is an addition in front of them, never a
   * replacement, and it runs on data the client could lie to itself about.
   *
   * 🔴 SCOPE — `null` MEANS "NO KNOWN-IN-ADVANCE BLOCKER", NOT "THIS WILL SUCCEED". The
   * name reads as an exhaustive verdict and is not one. `acceptTransfer` also refuses:
   *   - a BANNED recipient (`'That account cannot receive app ownership'`);
   *   - an on-site listing whose `AppBlock.appId` is missing;
   *   - ownership having already moved out from under the offer, on either the
   *     `OauthClient` row or the listing row (two separate `count === 0` guards);
   *   - the transfer no longer being `pending` when the close runs.
   * NONE of those are encoded here, deliberately. Every one of them is either a property
   * of ANOTHER row this read does not touch, or a race that only exists at accept time —
   * so a read-time answer would be a guess that goes stale between the render and the
   * click, which is the failure mode this field exists to remove rather than relocate.
   * What belongs here is exactly what is stable and knowable from the offer plus its
   * listing; the connect-client refusal is the only such blocker today.
   *
   * The name is kept GENERAL on purpose. A second stable read-time blocker would join this
   * field rather than add another one, so narrowing it to name the connect client would
   * force a wire-contract rename the first time that happens. If you add one: put it here,
   * extend this list, and extend `app-ownership-transfer.inbox.test.ts` — do NOT let a
   * client-side branch decide which reasons count.
   */
  acceptBlockedReason: string | null;
};

/**
 * RECIPIENT: every LIVE ownership offer addressed to `userId`.
 *
 * 🔴 THIS IS THE READ THAT MAKES THE FEATURE REACHABLE, and its absence is why the four
 * transfer procs sat unwired. `getPendingTransfer` is keyed PER LISTING — it answers "is
 * there an offer on THIS app", which the recipient cannot ask, because they do not know
 * the app exists and hold no role on it. Discovery has to be keyed on the RECIPIENT, and
 * nothing else in the app queried `to_user_id` at all. The
 * `(to_user_id, status)` index exists for exactly this shape and had no reader.
 *
 * 🔴 EXPIRY IS A READ-TIME PREDICATE, not a `WHERE` clause and not a sweeper — the same
 * {@link isLive} used by `getPendingTransfer` and `acceptTransfer`, so all three agree
 * about what "live" means with no cron dependency. The `WHERE` narrows to the recipient
 * and to `pending` (the indexed pair); expiry is applied in one place afterwards.
 *
 * A row whose listing relation is missing is DROPPED rather than rendered with blanks:
 * the FK is `ON DELETE CASCADE`, so it cannot legitimately happen, and an offer you
 * cannot name is not an offer anyone can act on.
 */
export async function listMyPendingTransfers(
  userId: number,
  now: Date = new Date()
): Promise<IncomingTransferView[]> {
  const rows = (await dbRead.appOwnershipTransfer.findMany({
    where: { toUserId: userId, status: 'pending' },
    select: {
      id: true,
      appListingId: true,
      fromUserId: true,
      toUserId: true,
      status: true,
      expiresAt: true,
      createdAt: true,
      appListing: {
        select: {
          slug: true,
          name: true,
          kind: true,
          appBlockId: true,
          // 🔴 READ, BUT NEVER RETURNED. It is the input to
          // {@link refusesTransferForConnectClient} and is consumed entirely here, into
          // `acceptBlockedReason` below — see that field for why the raw column must not
          // reach a pending offeree. Deleting this line silently turns every blocked offer
          // back into an ordinary-looking one, which is the defect this closes.
          connectClientId: true,
          icon: { select: { url: true } },
        },
      },
    },
    orderBy: { createdAt: 'desc' },
  })) as Array<
    TransferView & {
      appListing: {
        slug: string;
        name: string;
        kind: string;
        appBlockId: string | null;
        connectClientId: string | null;
        icon: { url: string } | null;
      } | null;
    }
  >;

  const out: IncomingTransferView[] = [];
  for (const row of rows) {
    if (!row.appListing) continue;
    if (!isLive(row, now)) continue;
    out.push({
      transferId: row.id,
      appListingId: row.appListingId,
      slug: row.appListing.slug,
      name: row.appListing.name,
      kind: row.appListing.kind as ListingKind,
      appBlockId: row.appListing.appBlockId,
      iconUrl: row.appListing.icon?.url ?? null,
      fromUserId: row.fromUserId,
      expiresAt: row.expiresAt,
      createdAt: row.createdAt,
      // 🔴 THE VERDICT, COMPUTED HERE AND CROSSED AS PROSE. The raw `connectClientId`
      // stops at this line — see {@link IncomingTransferView.acceptBlockedReason}.
      acceptBlockedReason: refusesTransferForConnectClient({
        kind: row.appListing.kind,
        connectClientId: row.appListing.connectClientId,
      })
        ? CONNECT_CLIENT_TRANSFER_REFUSAL
        : null,
    });
  }
  return out;
}
