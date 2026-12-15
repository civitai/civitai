import { Prisma } from '@prisma/client';
import { dbRead, dbWrite } from '~/server/db/client';
// Type-only: erased at compile time.
import type { ListingEditorRole } from '~/server/services/blocks/app-access.service';
import {
  isIssueTrackerColumnAvailable,
  readListingIssueTrackerUrl,
  readListingIssueTrackerUrlForRender,
  writeListingIssueTrackerUrl,
  type ListingIssueTrackerRead,
} from '~/server/services/blocks/app-listing-issue-tracker.service';
import {
  readListingSourceRepoUrl,
  sourceRepoWriteFragment,
  type ListingSourceRepoRead,
} from '~/server/services/blocks/app-listing-source-repo.service';
import {
  readListingBeta,
  type ListingBetaRead,
} from '~/server/services/blocks/app-listing-beta.service';
import { assertModeratorMayUseShadow } from '~/server/services/blocks/app-listing-moderator-edit';
import { cloneListingRedSlots } from '~/server/services/blocks/listing-media-split.service';
import { newAppListingId, newAppListingScreenshotId, newUlid } from '~/server/utils/app-block-ids';
import type { AccessDb } from '~/server/services/blocks/app-access.service';

// Apart from offsite-listing.service: the asset service mints a revision on an owner's first
// edit, and offsite-listing.service imports the asset service's floor gates
// (docs/dev/import-cycles.md).

/** Typed failures of the author listing paths (mirrors publish-request's WithdrawRequestError). */
export type OffsiteRequestErrorCode =
  | 'NOT_FOUND'
  | 'NOT_OWNED'
  | 'NOT_PENDING'
  // Author tried to edit a `removed` (mod-taken-down) listing — mod-only.
  | 'FORBIDDEN'
  // Author tried to edit a `rejected` listing (no row exists) — resubmit instead.
  | 'MUST_RESUBMIT'
  // A shadow-draft revision precondition failed (not a shadow / not a draft /
  // a concurrent revision is already pending / the parent isn't approved).
  | 'INVALID_REVISION'
  // The author tried to change a MATERIAL field (externalUrl / name / contentRating /
  // sourceRepoUrl / the disclosed scope mask) on a listing the OWNER has unpublished.
  // Trivial copy edits on that listing are fine; a material one has to go back through
  // review, which means republishing first and editing through the shadow path.
  | 'MATERIAL_CHANGE_BLOCKED';

export class OffsiteRequestError extends Error {
  readonly code: OffsiteRequestErrorCode;
  constructor(code: OffsiteRequestErrorCode, message: string) {
    super(message);
    this.name = 'OffsiteRequestError';
    this.code = code;
  }
}

/**
 * A minimal listing projection used by the author edit paths (owner-check + state).
 */
export type EditableListing = {
  id: string;
  kind: string;
  slug: string;
  status: string;
  /**
   * The CALLER's role on this listing, as resolved by the access gate in
   * {@link loadOwnedEditableListing} — never `null`, because a null role throws there.
   *
   * 🔴 NOT THE SAME THING AS `userId` BELOW, and conflating them is the bug this exists to
   * prevent. `userId` is the listing's denormalized OWNER column; `callerRole` is who the
   * CALLER is relative to this row. They differ for every accepted editor seat.
   */
  callerRole: ListingEditorRole;
  userId: number;
  revisionOfId: string | null;
  name: string;
  tagline: string | null;
  description: string | null;
  category: string | null;
  contentRating: string | null;
  externalUrl: string | null;
  connectClientId: string | null;
  connectRequestedScopes: number | null;
  connectScopeJustifications: Prisma.JsonValue | null;
  iconId: number | null;
  coverId: number | null;
  /**
   * The public source-repository link, resolved SEPARATELY from the select below.
   *
   * 🔴 IT IS DELIBERATELY NOT IN `editableListingSelect`. `source_repo_url` is a
   * MANUAL-APPLY column, so naming it in that select would make every author edit and
   * every `beginListingRevision` throw P2022 until a human runs the migration —
   * breaking two pre-existing flows for an additive field. `loadOwnedEditableListing`
   * fills it via the guarded `readListingSourceRepoUrl` instead.
   */
  sourceRepoUrl: string | null;
  /** See {@link ListingSourceRepoRead.available} — `false` ⇒ never write the column. */
  sourceRepoAvailable: boolean;
  /**
   * The issue-tracker / support link, read SEPARATELY by raw SQL — the column is no-type and
   * cannot be in `editableListingSelect`. `issueTrackerAvailable: false` ⇒ never write it.
   */
  issueTrackerUrl: string | null;
  issueTrackerAvailable: boolean;
  /**
   * The author's beta declaration, resolved SEPARATELY from the select below.
   *
   * 🔴 DELIBERATELY NOT IN `editableListingSelect`, for the same reason `sourceRepoUrl` is
   * not: `is_beta` / `beta_message` are MANUAL-APPLY columns, so naming them in that select
   * would make every author edit and every `beginListingRevision` throw P2022 until a human
   * runs the migration — breaking two pre-existing flows for an additive field.
   * `loadOwnedEditableListing` fills these via the guarded `readListingBeta` instead.
   */
  isBeta: boolean;
  betaMessage: string | null;
  /** See {@link ListingBetaRead.available} — `false` ⇒ never write the columns. */
  betaAvailable: boolean;
};

const editableListingSelect = {
  id: true,
  kind: true,
  slug: true,
  status: true,
  userId: true,
  revisionOfId: true,
  name: true,
  tagline: true,
  description: true,
  category: true,
  contentRating: true,
  externalUrl: true,
  connectClientId: true,
  connectRequestedScopes: true,
  connectScopeJustifications: true,
  iconId: true,
  coverId: true,
} as const;

/**
 * The caller's role on this listing — `'owner'`, `'editor'`, `'moderator'` (only when
 * `isModerator` and no seat), or `null` for no access.
 *
 * 🔴 Every author gate on a listing (here and in offsite-listing.service) asks this, never
 * `listing.userId !== userId`: that column is a denormalized copy of the owner, and comparing
 * against a stale copy refuses the real owner and admits whoever it names.
 * `resolveListingAccess` resolves the owner kind-aware (issue #3844), hops a shadow revision
 * to its parent, and answers the seat question in the same call.
 *
 * The copy goes stale on a shadow revision: {@link beginListingRevision} clones the parent's
 * `userId`, an ownership transfer updates only the parent row, and
 * `offsite-listing.service::applyApprovedRevision` never copies `userId` back, so after a
 * transfer a shadow names the old owner. Every author path that can be handed a shadow id
 * reaches it: offsite-listing's `updateRevisionDraft` → {@link loadOwnedEditableListing}, and
 * its `submitListingRevision`.
 *
 * Costs one extra read on the owner path, which is acceptable on an edit path.
 */
export async function resolveListingRole(
  listingId: string,
  userId: number,
  isModerator = false,
  /** The database the access read runs on; the replica unless set. */
  db?: AccessDb
): Promise<ListingEditorRole | null> {
  const { resolveListingAccess, listingEditorRole } = await import(
    '~/server/services/blocks/app-access.service'
  );
  const access = await (db
    ? resolveListingAccess(listingId, userId, db)
    : resolveListingAccess(listingId, userId));
  if (!access) return null;
  return listingEditorRole(access.role, isModerator);
}

/**
 * Load a listing and assert the caller may edit it: its OWNER, an ACCEPTED
 * collaborator ON THE LISTING (seats are listing-keyed since the re-key; the backing
 * AppBlock is not the seat key, and an off-site listing has none), or — when
 * `isModerator` — a moderator, as role `moderator`. Writers record a moderator edit
 * with `withModeratorEditAudit`, in the write transaction.
 *
 * 🔴 THE OWNER HALF IS `resolveListingRole`, NOT `listing.userId` — the row loaded here
 * carries the DENORMALIZED copy, which is stale-able for onsite. See
 * {@link resolveListingRole}.
 */
export async function loadOwnedEditableListing(
  listingId: string,
  userId: number,
  isModerator = false
): Promise<EditableListing> {
  const listing = (await dbRead.appListing.findUnique({
    where: { id: listingId },
    select: editableListingSelect,
  })) as Omit<
    EditableListing,
    | 'sourceRepoUrl'
    | 'sourceRepoAvailable'
    | 'issueTrackerUrl'
    | 'issueTrackerAvailable'
    | 'isBeta'
    | 'betaMessage'
    | 'betaAvailable'
  > | null;
  if (!listing) {
    throw new OffsiteRequestError('NOT_FOUND', `listing ${listingId} not found`);
  }
  // 🔴 THE RESOLVED ROLE IS KEPT AND RETURNED, not merely null-checked — and note that
  // this function's NAME oversells its gate. It admits the OWNER *or* an accepted editor
  // seat (that is what `resolveListingRole` returns non-null for); "Owned" here means "you
  // hold a role on it", not "you own it". Callers that need to distinguish the two — the
  // repair-state copy does, because Republish is owner-only — read `callerRole` rather
  // than re-deriving it from a second read or from the session.
  const callerRole = await resolveListingRole(listingId, userId, isModerator);
  if (callerRole === null) {
    throw new OffsiteRequestError('NOT_OWNED', 'you can only edit your own listings');
  }
  // Guarded second read for the MANUAL-APPLY `source_repo_url` column — see the
  // `sourceRepoUrl` field note on `EditableListing`. Costs one extra round trip on an
  // author edit path (a handful of calls per editing session, not a hot read); the
  // alternative is a select that 500s the whole edit flow until a human runs SQL.
  // The three guarded reads issue together, so the edit path costs one extra round trip, not
  // three. Each degrades independently: an environment can have one migration and not another.
  const [sourceRepo, beta, issueTracker]: [
    ListingSourceRepoRead,
    ListingBetaRead,
    ListingIssueTrackerRead
  ] = await Promise.all([
    readListingSourceRepoUrl(listingId, dbRead),
    readListingBeta(listingId, dbRead),
    // Degrades to "unavailable" on ANY error: an author write of the link is then refused, and
    // every other edit proceeds exactly as before.
    readListingIssueTrackerUrlForRender(listingId, dbRead),
  ]);
  return {
    ...listing,
    callerRole,
    sourceRepoUrl: sourceRepo.value,
    sourceRepoAvailable: sourceRepo.available,
    issueTrackerUrl: issueTracker.value,
    issueTrackerAvailable: issueTracker.available,
    isBeta: beta.isBeta,
    betaMessage: beta.betaMessage,
    betaAvailable: beta.available,
  };
}

export type BeginListingRevisionResult = { shadowId: string; created: boolean };

/**
 * AUTHOR: create (or re-open) a shadow-draft revision of an APPROVED listing.
 *
 * Idempotent: if a shadow (an AppListing with revisionOfId === parentId) already
 * exists it is returned as-is (so re-entering the edit flow doesn't clone a second
 * shadow). Otherwise the approved parent is cloned into a hidden DRAFT AppListing
 * — scalars copied, appBlockId NULL, a synthetic unique slug (`rev-<ulid>`, never
 * public), revisionOfId = parentId, owned by the parent's owner — and each of the
 * parent's screenshots is copied (imageId/order/caption), as are its civitai.red icon /
 * cover overrides (`cloneListingRedSlots`). The author then edits
 * the shadow's ASSETS via the EXISTING setIcon/setCover/addScreenshot procs by
 * passing the shadow id (no new asset procs).
 */
export async function beginListingRevision(opts: {
  listingId: string;
  userId: number;
  isModerator?: boolean;
  /** A moderator's revision is opened only by the write that needs it. */
  allowModeratorMint?: boolean;
}): Promise<BeginListingRevisionResult> {
  const { listingId, userId, isModerator = false, allowModeratorMint = false } = opts;
  const parent = await loadOwnedEditableListing(listingId, userId, isModerator);

  if (parent.revisionOfId != null) {
    throw new OffsiteRequestError('INVALID_REVISION', 'cannot open a revision of a revision draft');
  }
  if (parent.status !== 'approved') {
    throw new OffsiteRequestError(
      'INVALID_REVISION',
      `only an approved listing can be revised (status is ${parent.status})`
    );
  }

  // Idempotent reuse: a parent has at most one in-flight shadow.
  const existing = await dbRead.appListing.findFirst({
    where: { revisionOfId: listingId },
    select: { id: true },
  });
  if (existing) {
    if (parent.callerRole === 'moderator') {
      await assertModeratorMayUseShadow(dbWrite, { shadowId: existing.id, actorUserId: userId });
    }
    return { shadowId: existing.id, created: false };
  }
  if (parent.callerRole === 'moderator' && !allowModeratorMint) {
    throw new OffsiteRequestError(
      'FORBIDDEN',
      'a moderator’s revision is opened by saving an edit, not on its own'
    );
  }

  // 🔴 RE-READ THE SOURCE REPO ON THE **PRIMARY**, not from `parent` (which came off the
  // REPLICA via `loadOwnedEditableListing`). The two clients can disagree about this
  // column for a few seconds after the manual `ALTER TABLE`, and the disagreement DELETES
  // DATA in exactly one direction: clone-time reads the replica and sees "unavailable",
  // so the shadow is created WITHOUT the column; apply-time reads the primary
  // (`applyApprovedRevision`, inside its own tx) and sees "available", so the fragment
  // emits `{sourceRepoUrl: null}` and the approve wipes the parent's live public link —
  // no error, no moderator-visible diff, the link simply gone.
  //
  // Reading on the primary makes both ends of the round trip ask the SAME database, so
  // the pair is consistent by construction rather than by luck of replication timing.
  // It costs one query on a path that already runs a transaction, and only when a shadow
  // is actually being minted (the idempotent-reuse return above is ahead of it).
  const parentSourceRepo = await readListingSourceRepoUrl(listingId, dbWrite);
  // The issue-tracker link, on the same terms and for the same reason (the apply copies the
  // shadow's value unconditionally, so an uncopied link would be CLEARED at approve). Probed and
  // read on the PRIMARY, OUTSIDE the transaction, so the in-transaction write below can only run
  // against a column that exists.
  const parentIssueTracker: ListingIssueTrackerRead = (await isIssueTrackerColumnAvailable(dbWrite))
    ? await readListingIssueTrackerUrl(listingId, dbWrite)
    : { available: false, value: null };

  const shadowId = newAppListingId();
  // Synthetic, globally-unique slug: the shadow is never public, but slug is
  // @unique, so it must not collide with the parent or any other listing.
  const shadowSlug = `rev-${newUlid()}`;

  try {
    await dbWrite.$transaction(async (tx) => {
      // Re-check inside the tx (primary) that no shadow was created concurrently.
      const race = await tx.appListing.findFirst({
        where: { revisionOfId: listingId },
        select: { id: true },
      });
      if (race) return; // lost the race — the other caller's shadow stands.
      await tx.appListing.create({
        data: {
          id: shadowId,
          kind: parent.kind,
          status: 'draft',
          slug: shadowSlug,
          revisionOfId: listingId,
          name: parent.name,
          tagline: parent.tagline,
          description: parent.description,
          category: parent.category,
          contentRating: parent.contentRating,
          externalUrl: parent.externalUrl,
          // 🔴 CARRIED ONTO THE SHADOW, or a revision that does NOT touch the source
          // link would silently CLEAR it on approve — `applyApprovedRevision` copies the
          // shadow's value onto the parent unconditionally, so an uncopied column here
          // becomes a deletion there. Same reasoning as `connectRequestedScopes` below.
          // Omitted entirely (not null) when the manual-apply column is unreadable, so
          // opening a revision keeps working before the migration lands.
          //
          // 🔴 FROM THE PRIMARY READ ABOVE, NOT FROM `parent` — see that comment. A
          // replica-sourced `available: false` paired with a primary-sourced
          // `available: true` at apply time is what silently clears a live link.
          ...sourceRepoWriteFragment(parentSourceRepo),
          // 🔴 NO BETA COLUMNS ON THE CLONE, DELIBERATELY, and this used to carry them.
          // Beta is never staged — every write targets the live listing — so a shadow's beta
          // columns are not a source of truth for anything. They were cloned for ONE reason:
          // the moderator review preview renders the shadow row and had to show the beta
          // framing. `getListingPreviewForReview` now reads beta from the PARENT for a
          // shadow, so the clone bought nothing and cost an ordering constraint on
          // `updateListing` that hoisted a write above the patch validation.
          connectClientId: parent.connectClientId,
          // Carry the disclosed OAuth scope subset + justifications onto the shadow so
          // a revision that DOESN'T touch scopes preserves them (and one that does
          // overwrites them via buildListingPatchData).
          connectRequestedScopes: parent.connectRequestedScopes,
          connectScopeJustifications:
            parent.connectScopeJustifications === null
              ? Prisma.DbNull
              : (parent.connectScopeJustifications as Prisma.InputJsonValue),
          iconId: parent.iconId,
          coverId: parent.coverId,
          // A shadow has NO backing AppBlock (appBlockId is @unique — it stays on
          // the parent) and no publish request yet (submitListingRevision adds it).
          appBlockId: null,
          userId: parent.userId,
        },
      });
      const shots = await tx.appListingScreenshot.findMany({
        where: { appListingId: listingId },
        select: { imageId: true, order: true, caption: true },
        orderBy: { order: 'asc' },
      });
      if (shots.length > 0) {
        await tx.appListingScreenshot.createMany({
          data: shots.map(
            (s: { imageId: number | null; order: number; caption: string | null }) => ({
              id: newAppListingScreenshotId(),
              appListingId: shadowId,
              imageId: s.imageId,
              order: s.order,
              caption: s.caption,
            })
          ),
        });
      }
      // 🔴 The civitai.red icon / cover overrides are carried onto the shadow too, for the same
      // reason as the source link above: `applyApprovedRevision` applies the shadow's overrides
      // to the parent, so a revision that does not touch them must hold them already.
      await cloneListingRedSlots(tx, { fromListingId: listingId, toListingId: shadowId });
      if (parentIssueTracker.available && parentIssueTracker.value !== null) {
        await writeListingIssueTrackerUrl(tx, shadowId, parentIssueTracker.value);
      }
    });
  } catch (err) {
    // A concurrent creator committed its shadow between our in-tx read-check and
    // our INSERT → the partial-UNIQUE index on revision_of_id (WHERE NOT NULL)
    // rejects the duplicate with P2002. Collapse to the idempotent-reuse path
    // (the winner re-read below returns the standing shadow) instead of
    // surfacing the race as an error. Duck-type on `code` (the Prisma error
    // class isn't reliably constructible with a stale client). Re-throw anything
    // else.
    const code = (err as { code?: unknown })?.code;
    if (code !== 'P2002') throw err;
  }

  // If we lost the concurrent-create race (in-tx read-check OR a P2002 on
  // insert) the row we minted was never written; re-read the winning shadow so
  // the caller always gets a live shadow id.
  const winner = await dbWrite.appListing.findFirst({
    where: { revisionOfId: listingId },
    select: { id: true },
  });
  if (!winner) {
    throw new OffsiteRequestError('INVALID_REVISION', 'failed to open a revision draft');
  }
  return { shadowId: winner.id, created: winner.id === shadowId };
}
