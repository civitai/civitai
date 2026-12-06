import { Prisma } from '@prisma/client';
import { toQueueImage } from '~/server/utils/queue-image';
import {
  listApprovedPlacementRows,
  listPlacementTrackRows,
  listStickerPlacementRows,
} from '@civitai/db-queries/placement';
import { dbRead, dbWrite } from '~/server/db/client';
import { loadKyselyDb } from '~/server/db/kyselyDb.lazy';
import { logToAxiom } from '~/server/logging/client';
import { cosmeticCache } from '~/server/redis/caches';
import {
  holdPlacementEscrow,
  settlePlacement,
  MAX_LEG_ATTEMPTS,
} from '~/server/services/placement-escrow.service';
import { createFreePlacement } from '~/server/services/free-placement.service';
import { assertCanPlace } from '~/server/services/placement-moderation.service';
import { throwOnBlockedUserContent } from '~/server/services/blocklist.service';
import { onPlacementsTakenDown } from '~/server/events/points/hooks';
import { resolvePlacementSpaceFor } from '~/server/services/placement-space.service';
import { spendStickerUsesFor } from '~/server/services/sticker.service';
import { sendOrnamentHung } from '~/server/events/tree-farm/live';
import type { OrnamentHang } from '~/server/events/tree-farm/tree-farm.service';
import { findEventTreeByImage, placeOrnament } from '~/server/events/tree-farm/tree-farm.service';
import type { StickerPlacementRow } from '~/server/selectors/sticker-placement-row.selector';
import { isOrnamentData } from '~/shared/utils/ornament';
import {
  placementImageSelect,
  publishedPlacementImageWhere,
} from '~/server/selectors/placement-image.selector';
import { userWithCosmeticsSelect } from '~/server/selectors/user.selector';
import {
  throwAuthorizationError,
  throwBadRequestError,
  throwNotFoundError,
} from '~/server/utils/errorHandling';
import type { BuzzSpendType } from '~/shared/constants/buzz.constants';
import {
  isStickerKeptOffImage,
  STICKER_PLACEMENT_RATING_MASK,
  stickerPlacementRefusal,
} from '~/shared/constants/cosmetic-flags.constants';
import { Flags } from '~/shared/utils/flags';
import { isDefined } from '~/utils/type-guards';
import type { PlacementSpaceMode, PlacementStatus } from '~/shared/utils/placement';
import {
  PLACEMENT_QUEUE_PAGE_SIZE,
  PLACEMENT_SURFACES,
  encodePlacementQueueCursor,
  parsePlacementQueueCursor,
  placementQueueKeyset,
} from '~/shared/utils/placement';
import type {
  PlacementSettlementState,
  StickerPlacementData,
  StickerPlacementInput,
} from '~/shared/utils/sticker-placement';
import {
  isStickerPlacementData,
  normalizeStickerComment,
  normalizeStickerPlacement,
  parseStickerPlacementData,
  stickerMaxScale,
  stickerRemovableAt,
  STICKER_AUTO_SPACE_KEY,
  STICKER_PLACEMENT_MIN_OPACITY,
  STICKER_PLACEMENT_QUEUE_LIMIT,
} from '~/shared/utils/sticker-placement';
import type { StickerTrack } from '~/shared/utils/sticker-track';
import {
  sampleStickerTrack,
  stickerTrackFaintestShown,
  stickerTrackMaxScale,
  stickerTrackRefusal,
} from '~/shared/utils/sticker-track';
import { ownerOrModeratorViewer } from '~/server/auth/full-user-credential';
import { assertImageVisibleToViewer } from '~/server/services/image-visibility.service';
import { canSeeSongs } from '~/server/services/song-visibility-sql';
import type { MediaViewer } from '~/server/utils/image-media-visibility';
import { actsAsModerator, viewerCanSeeImageMedia } from '~/server/utils/image-media-visibility';

const SURFACE = 'sticker' as const;
const TARGET_TYPE = 'image' as const;

/**
 * NOT_FOUND unless the placer may open the image and see its media: the image page's rule
 * (published, scanned, not blocked, not hidden from them) plus their browsing level. Placing a
 * sticker and starting an auto-track both act on the media, so both routes call this first.
 */
export async function assertStickerTargetVisible(
  ctx: MediaViewer,
  imageId: number,
  { assertVisible = assertImageVisibleToViewer, canSeeMedia = viewerCanSeeImageMedia } = {}
) {
  const visible = await assertVisible({
    id: imageId,
    userId: ownerOrModeratorViewer(ctx)?.id,
    isModerator: actsAsModerator(ctx),
    music: canSeeSongs(ctx.user ?? undefined),
  });
  if (!(await canSeeMedia(ctx, visible))) throw throwNotFoundError();
}

/**
 * Records that nobody reviewed this placement, on the row, at the moment the
 * resolved mode is in hand.
 *
 * The `sticker-placement-auto-accepted` notification needs to tell an auto
 * approval from an owner approving in their queue, and nothing else on the row
 * can: both go through `settlePlacement({ action: 'approve', actorId: ownerId })`.
 * Reading `PlacementSpace` from the notification's SQL instead would re-derive
 * the image/post/user cascade that lives in `resolvePlacementSpace` alone, and
 * would read the mode as of the job rather than as of the approval.
 *
 * Both create paths call this. The free one is easy to miss and fails silently —
 * the notification simply never fires for free placements.
 *
 * The stamp records the SPACE, not the outcome. If the settle below throws, the
 * row stays pending, reaches the owner's queue, and this notification fires when
 * they approve it by hand, about a placement they did review. Left that way
 * knowingly: telling the two apart needs a column the row does not carry, and
 * the same is already true of a failed creation settling as `expired`. Do not
 * "fix" it with a WHERE clause; it would need the settle to mark itself.
 */
const autoSpaceStamp = (space: { mode: PlacementSpaceMode }) =>
  space.mode === 'auto' ? { [STICKER_AUTO_SPACE_KEY]: true } : {};

/**
 * How many pending placements one placer may have waiting on one owner.
 *
 * A cap rather than a rate limit: the cost is already real Buzz, so this is not
 * about spam economics but about a review queue an owner can actually work
 * through. Their remedy for the rest is block, which declines all of them.
 *
 * In the surface table because the free path enforces it too, and three copies
 * of one number is how they start disagreeing.
 */
const MAX_PENDING_PER_OWNER = PLACEMENT_SURFACES.sticker.maxPendingPerOwner;

/**
 * The note on a placement, if this viewer may read it.
 *
 * A hidden note stays readable to the three parties who have a reason to see it
 * — the owner who hid it, the placer who wrote and paid for it, and a moderator
 * acting on a report about it — and to nobody else. Hiding is the owner's
 * judgement about their own image, not a deletion: the text is what a report is
 * about, so a moderator opening one must be able to see what was said.
 *
 * Both fields are re-checked here rather than trusted from the payload.
 * `isStickerPlacementData` validates the geometry and stops there, which is
 * right — a row with a malformed note should still draw its sticker — so this
 * is the boundary where the note has to prove it is a string. `commentHidden`
 * is compared against `true` for the same reason: a hand-edited `"false"` is
 * truthy, and would hide a note nobody refused.
 */
const visibleStickerComment = (data: StickerPlacementData, isParty: boolean) => {
  if (typeof data.comment !== 'string' || !data.comment) return undefined;
  return data.commentHidden === true && !isParty ? undefined : data.comment;
};

/** The lock's expiry, or `null` once it has already passed. */
const nextRemovableAt = (approvedAt: Date) => {
  const removableAt = stickerRemovableAt(approvedAt);
  return removableAt > new Date() ? removableAt : null;
};

/**
 * The sticker the placer chose, from the primary, with ownership resolved.
 *
 * `userOwnedStickerCache` is a Redis cache over a `dbRead` replica. That is the
 * right thing for deciding whether to show a sticker in the picker and the wrong
 * thing here — this is a mutation guard, and a revocation committed seconds ago
 * must refuse rather than be filtered out one render later. Same distinction as
 * `assertCanPlace` versus `getBlockedPairIds`; keep both.
 */
async function loadPlaceableSticker({
  cosmeticId,
  placerId,
  imageId,
}: {
  cosmeticId: number;
  placerId: number;
  imageId: number;
}) {
  const [cosmetic] = await dbWrite.$queryRaw<
    {
      id: number;
      createdById: number | null;
      owned: boolean;
      flags: number;
      imageNsfwLevel: number;
      data: unknown;
    }[]
  >`
    SELECT c.id, c."createdById", c.data,
           EXISTS (
             SELECT 1 FROM "UserCosmetic" uc
             WHERE uc."cosmeticId" = c.id AND uc."userId" = ${placerId}
           ) AS owned,
           ${stickerImageEligibilityColumns(imageId)}
    FROM "Cosmetic" c
    WHERE c.id = ${cosmeticId} AND c.type = 'Sticker'::"CosmeticType"
  `;

  if (!cosmetic) throw throwBadRequestError('placement: that sticker no longer exists');
  if (!cosmetic.owned) throw throwAuthorizationError('placement: you do not own that sticker');
  if (isOrnamentData(cosmetic.data)) throw throwBadRequestError('placement: ornaments go on trees');
  if (isKeptOffRow(cosmetic)) throw throwBadRequestError(stickerPlacementRefusal(cosmetic.flags));

  return cosmetic;
}

/**
 * The two columns every primary-side rating check reads, selected against
 * `"Cosmetic" c`. One fragment so the placement and the approval cannot drift
 * apart on what a missing image means (unrated, so refused).
 */
const stickerImageEligibilityColumns = (imageId: number) => Prisma.sql`
  c.flags,
  COALESCE((SELECT i."nsfwLevel" FROM "Image" i WHERE i.id = ${imageId}), 0) AS "imageNsfwLevel"
`;

const isKeptOffRow = (row: { flags: number; imageNsfwLevel: number }) =>
  isStickerKeptOffImage({ cosmeticFlags: row.flags, imageNsfwLevel: row.imageNsfwLevel });

function trackStartPose(track: StickerTrack) {
  const { x, y, scale, rotation } = sampleStickerTrack(track, 0);
  return { x, y, scale, rotation };
}

export type CreateStickerPlacement = {
  /**
   * 🔴 From the session, never from the request body. Every free-tier rule —
   * the daily allowance, never-twice-here, the block and suspension checks — is
   * a statement *about* this id, so none of them notice when it is the wrong
   * one: a placer read off the payload would spend someone else's allowance and
   * place under their name with nothing raising.
   */
  placerId: number;
  /** From the session too. Event access lets moderators play a flagged event's preview. */
  placerIsModerator?: boolean;
  imageId: number;
  data: Omit<StickerPlacementInput, 'cosmeticId'> & { cosmeticId: number };
  /** Movement over a video. Its pose at time zero replaces the one in `data`. */
  track?: StickerTrack;
  /**
   * Which of the two offers the placer took. A choice, not a claim: it selects
   * the path, and the path re-decides every rule for itself under a lock. The
   * number the client rendered is stale by the time it is read, so a `true` here
   * is a request for a free slot rather than an assertion that one is free.
   */
  free?: boolean;
  /**
   * The domain's currency, decided at the router from the request's own feature
   * flags rather than anything the client sends — a client-supplied currency
   * would let a request on one domain spend the other's Buzz.
   */
  spendType: BuzzSpendType;
};

/**
 * A placer's optional note travels with the placement it belongs to.
 *
 * Not a comment: this is one immutable line bought with the
 * placement, and giving it the comment system's identity would give it that
 * system's edit, reply and notification behaviour — none of which anyone asked
 * for, all of which would then need their own answer to "the owner accepted the
 * sticker and refused the note".
 */
const commentFrom = (data: { comment?: string | null }) => normalizeStickerComment(data.comment);

/**
 * Places a sticker on an image, charging a use and the owner's price.
 *
 * Every guard here refuses on the mutation. A listing that filters is not a
 * mutation that refuses, and v1 shipped that mistake five times.
 *
 * **Ordering, which is the whole design of this function:**
 *
 * The placement row has to be committed before the escrow can be taken — its id
 * is a parameter to the hold, and the hold's ledger rows carry a foreign key to
 * it. So "create and hold in one transaction" is not available, and threading a
 * transaction through would be worse: it would put a Buzz call inside an open
 * Prisma transaction, and the hold's claim rows are *designed* to outlive the
 * caller so the sweeper can finish what a crash interrupted. Rolling them back
 * destroys the evidence recovery depends on.
 *
 * So the row is created, the escrow is taken, and anything that throws after the
 * row exists expires it. Expiry refunds both holds in full through real refunds
 * of real holds, so a partial hold reverses in the exact currency mix it was
 * drawn from, and the row lands in a terminal state nobody sees. If that
 * compensating settle also fails — Buzz still down — `holdPlacementEscrow` has
 * already stamped `expiresAt`, so the expiry job reaches it anyway.
 *
 * The use is spent *after* the escrow lands, so a failed charge cannot consume
 * one. The pre-check below is a courtesy refusal; the spend is the authority,
 * and it is all-or-nothing under `FOR UPDATE`.
 */
export async function createStickerPlacement({
  placerId,
  placerIsModerator,
  imageId,
  data: requested,
  track,
  free = false,
  spendType,
}: CreateStickerPlacement) {
  // A tree takes ornaments by its own rule only; its post space is `off`, so the paths below would refuse it.
  const tree = await findEventTreeByImage(imageId);
  if (tree)
    return placeOrnament({
      placerId,
      placerIsModerator,
      imageId,
      data: requested,
      hasTrack: !!track,
      onHung: (hang) => sendHungOrnament(hang),
    });

  // `data` stays the pose every reader draws, so a moving sticker is drawn where it starts by
  // anything that does not know about tracks, and the size check below sees the real start.
  const data = track ? { ...requested, ...trackStartPose(track) } : requested;
  const space = await resolvePlacementSpaceFor({
    surface: SURFACE,
    targetType: TARGET_TYPE,
    targetId: imageId,
  });

  if (space.mode === 'off')
    throw throwBadRequestError('placement: this creator is not accepting stickers here');

  // Placing on your own content would charge you and pay you, minus the
  // platform's cut — a fee for decorating your own image. Refused rather than
  // priced at zero: free self-placement is a product decision, and allowing it
  // later is additive where charging for it wrongly is not.
  if (space.ownerId === placerId)
    throw throwBadRequestError('placement: you cannot place a sticker on your own content');

  // Above the free branch, so both creation routes scan the note they store.
  await throwOnBlockedUserContent(commentFrom(data), { surface: 'sticker-placement' });

  // The creator's size limit, refused rather than clamped. Quietly shrinking a
  // sticker someone just paid for is the same shape as v1's recurring defect: a
  // rule applied as a filter where a refusal was needed. The editor also caps
  // its handles, so reaching this means the limit moved or the request did not
  // come from the editor.
  //
  // Not applied retroactively — existing placements were accepted at the size
  // they were accepted at, and a creator lowering their limit is not a licence
  // to take back something already paid for.
  const maxScale = stickerMaxScale(space.settings);
  if (data.scale > maxScale || (track && stickerTrackMaxScale(track) > maxScale))
    throw throwBadRequestError(
      `placement: this creator allows stickers up to ${Math.round(
        maxScale * 100
      )}% of the image width`
    );

  // A key multiplies the placer's own opacity, so the floor applies to the product. The schema
  // checks each factor; only here are both known.
  const faintest = track && stickerTrackFaintestShown(track);
  if (faintest != null && faintest * (data.opacity ?? 1) < STICKER_PLACEMENT_MIN_OPACITY - 1e-9)
    throw throwBadRequestError(
      `placement: a shown sticker must be at least ${Math.round(
        STICKER_PLACEMENT_MIN_OPACITY * 100
      )}% opaque`
    );

  // Only the resolved space knows the image's type, so this cannot sit in the schema.
  if (track && space.mediaType !== 'video')
    throw throwBadRequestError('placement: movement can only be recorded on a video');

  // Everything below is the paid path: the escrow, the price, and the two
  // refusals `createFreePlacement` makes for itself under its lock. Branching
  // here rather than threading `free` through them keeps one creation route per
  // offer — the alternative is a paid path with free-shaped holes in it, which
  // is the guard-versus-filter shape this feature has already shipped five
  // times.
  if (free) return placeFreeSticker({ placerId, imageId, data, track, space });

  // Below the branch rather than above it, and not a `!free` condition: a
  // creator can open free capacity on a space they have never priced, so an
  // unset price is only a refusal for the offer that needs one. Placed here it
  // also narrows the type for the escrow, which a conditional guard cannot.
  if (space.price == null)
    throw throwBadRequestError('placement: this creator has not set a price yet');

  await assertCanPlace({ ownerId: space.ownerId, placerId });

  const pending = await dbWrite.placement.count({
    where: { surface: SURFACE, ownerId: space.ownerId, placerId, status: 'pending' },
  });
  if (pending >= MAX_PENDING_PER_OWNER)
    throw throwBadRequestError(
      'placement: you already have the maximum pending placements with this creator'
    );

  const sticker = await loadPlaceableSticker({ cosmeticId: data.cosmeticId, placerId, imageId });
  await assertHasUse({ userId: placerId, cosmeticId: sticker.id });

  const comment = commentFrom(data);

  const placement = await dbWrite.placement.create({
    data: {
      surface: SURFACE,
      targetType: TARGET_TYPE,
      targetId: imageId,
      ownerId: space.ownerId,
      placerId,
      // The seller lives on the row rather than being passed to settlement,
      // which is resumable: a sweeper that never saw the argument would strand
      // their share with no record anyone was owed.
      sellerId: sticker.createdById,
      amount: space.price,
      status: 'pending',
      data: {
        cosmeticId: sticker.id,
        ...normalizeStickerPlacement(data),
        // Omitted rather than stored as an empty string, so "left the field
        // blank" and "wrote nothing but spaces" are the same row.
        ...(comment ? { comment } : {}),
        ...autoSpaceStamp(space),
      },
      ...(track ? { track } : {}),
    },
    select: { id: true },
  });

  try {
    await holdPlacementEscrow({
      placementId: placement.id,
      placerId,
      surface: SURFACE,
      amount: space.price,
      spendType,
    });

    await spendStickerUsesFor({ userId: placerId, counts: new Map([[sticker.id, 1]]) });
  } catch (error) {
    await settlePlacement({ placementId: placement.id, action: 'expire' }).catch((settleError) =>
      // Not swallowed silently: the row still has a deadline, so the expiry job
      // will reach it, but a compensating settle that fails means Buzz is held
      // for a placement the user was told failed.
      logToAxiom({
        name: 'sticker-placement',
        type: 'error',
        message: 'could not unwind a placement whose escrow failed',
        placementId: placement.id,
        error: (settleError as Error).message,
      })
    );
    throw error;
  }

  // `auto` settles immediately, which is what makes the placement live. `review`
  // leaves it pending, visible only to its placer, until the owner acts.
  if (space.mode === 'auto')
    await settlePlacement({
      placementId: placement.id,
      action: 'approve',
      actorId: space.ownerId,
    });

  return { placementId: placement.id, status: space.mode === 'auto' ? 'approved' : 'pending' };
}

/**
 * The same placement, taken out of the creator's free capacity instead of paid
 * for.
 *
 * Free of Buzz, not of everything: the use still comes out of the placer's
 * sticker inventory, so a free placement costs the same thing the paid one does
 * minus the creator's price.
 *
 * **No refusal is re-implemented here.** The mode, the self-placement rule, the
 * block and suspension checks, the per-owner pending cap, the daily allowance,
 * never-twice-here and the slot count all live inside `createFreePlacement`,
 * where the last three are decided under a lock in the transaction that
 * inserts. Anything this function checked instead would be a second opinion
 * that is free to disagree with the one that actually holds.
 *
 * 🔴 **The approval at the end is not optional.** `createFreePlacement` always
 * writes `pending` and deliberately never settles — settlement is the money
 * path and does I/O, and the claim runs inside a transaction. Sticker's
 * `allowedModes` includes `auto`, so an auto space is reachable here, and
 * without this the placement sits pending for 48 hours holding a slot while the
 * placer has been told it is live and the creator watches a review queue they
 * turned off. It fails silently in both directions, which is why it is the last
 * thing this function does rather than a caller's job.
 */
async function placeFreeSticker({
  placerId,
  imageId,
  data,
  track,
  space,
}: {
  placerId: number;
  imageId: number;
  data: Omit<StickerPlacementInput, 'cosmeticId'> & { cosmeticId: number };
  track?: StickerTrack;
  space: Awaited<ReturnType<typeof resolvePlacementSpaceFor>>;
}) {
  const sticker = await loadPlaceableSticker({ cosmeticId: data.cosmeticId, placerId, imageId });
  await assertHasUse({ userId: placerId, cosmeticId: sticker.id });

  const comment = commentFrom(data);

  const placement = await createFreePlacement({
    surface: SURFACE,
    targetType: TARGET_TYPE,
    targetId: imageId,
    placerId,
    // Carried for the same reason the paid path carries it — settlement is
    // resumable and a sweeper never sees an argument. A free approval plans no
    // legs, so nothing is ever paid out against it.
    sellerId: sticker.createdById,
    data: {
      cosmeticId: sticker.id,
      ...normalizeStickerPlacement(data),
      ...(comment ? { comment } : {}),
      ...autoSpaceStamp(space),
    },
    track,
  });

  try {
    await spendStickerUsesFor({ userId: placerId, counts: new Map([[sticker.id, 1]]) });
  } catch (error) {
    await discardFreePlacement(placement.id);
    throw error;
  }

  if (space.mode === 'auto')
    await settlePlacement({
      placementId: placement.id,
      action: 'approve',
      actorId: space.ownerId,
    });

  return { placementId: placement.id, status: space.mode === 'auto' ? 'approved' : 'pending' };
}

/**
 * The unwind for a free placement, which DELETES the row rather than expiring
 * it.
 *
 * The paid path expires, because the escrow's claim rows are the evidence
 * recovery depends on and rolling them back destroys it. A free row has none —
 * no holds, no ledger, nothing carrying a foreign key to it — so there is
 * nothing to preserve, and expiring it would cost the placer their whole day:
 * the daily allowance counts on `createdAt` across every status, so an expired
 * row is indistinguishable from one a creator declined. Being unforgiving about
 * a decline is deliberate; being unforgiving about our own failed spend is not.
 *
 * Scoped to a pending free row so a claim someone has since acted on cannot be
 * deleted out from under them.
 */
async function discardFreePlacement(placementId: number) {
  try {
    await dbWrite.placement.deleteMany({
      where: { id: placementId, free: true, status: 'pending' },
    });
  } catch (error) {
    // The row still carries its deadline, so the expiry sweep releases the
    // creator's slot within the window either way. What is lost is the placer's
    // free placement for the day, which is why this is worth a line rather than
    // a swallow.
    logToAxiom({
      name: 'sticker-placement',
      type: 'error',
      message: 'could not discard a free placement whose use spend failed',
      placementId,
      error: (error as Error).message,
    });
  }
}

/**
 * A courtesy refusal before any money moves. The spend after the escrow is the
 * authority — this only exists so "you're out of uses" arrives before a charge
 * and a refund rather than as a surprising round trip.
 */
async function assertHasUse({ userId, cosmeticId }: { userId: number; cosmeticId: number }) {
  const [balance] = await dbWrite.$queryRaw<{ spendable: number | null; unlimited: boolean }[]>`
    SELECT SUM("remaining")::int AS spendable, bool_or("remaining" IS NULL) AS unlimited
    FROM "UserCosmetic"
    WHERE "userId" = ${userId} AND "cosmeticId" = ${cosmeticId}
  `;

  if (!balance?.unlimited && (balance?.spendable ?? 0) < 1)
    throw throwBadRequestError(
      "You don't have any uses left on that sticker. Buy more to keep placing it."
    );
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export type StickerPlacementView = {
  id: number;
  imageId: number;
  placerId: number;
  ownerId: number;
  status: PlacementStatus;
  amount: number;
  /** Placed against the creator's free capacity, so no Buzz moved for it. */
  free: boolean;
  data: StickerPlacementData;
  /**
   * When it was placed, which is what decides what covers what — and, on the
   * detail view, the order and the pacing of the reveal. Carried on the listing
   * rather than left to `getStickerPlacementDetail`: a client that has to ask
   * per placement cannot order them until every one of those queries lands, so
   * the layer order would settle after paint.
   */
  placedAt: Date;
  /** True only for the placer's own placement awaiting the owner. */
  isPending: boolean;
  /** Whether this placement carries a note the viewer may read. */
  hasComment: boolean;
  /**
   * Kept off this image by a moderator flag, so it is not in the approved count.
   * Set only on a moderator's combined listing — the one listing that shows such
   * rows — and absent everywhere else, so no other payload changes shape.
   */
  keptOff?: true;
};

/**
 * Who placed one sticker, and when.
 *
 * Its own query rather than a wider `getStickerPlacements`: that one runs for
 * every image on a feed page, and joining a user onto every placement would pay
 * for the hover card on every sticker nobody hovers.
 *
 * The visibility rule is repeated here on purpose. It matches
 * `getStickerPlacements`, but a caller reaching this with an id it guessed has
 * not been through that query, so leaving the check to the listing would make
 * every pending placement's placer readable by anyone who could count.
 */
export async function getStickerPlacementDetail({
  placementId,
  viewerId,
  isModerator = false,
}: {
  placementId: number;
  viewerId?: number;
  /**
   * A moderator is party to neither side of a pending placement, so the scoping
   * below hides it from the only role that can act on it — and the surfaces
   * built on this read then say "no longer live" about something that is
   * pending, with no action offered. Widened for moderators specifically rather
   * than loosened for everyone: the rule that a pending placement is visible to
   * exactly the placer and the owner is what stops it being enumerable.
   *
   * **Widened to the other live status, not to every status.** Dropping the
   * filter would also return declined, expired and removed rows, and every
   * consumer reads a miss here as "this placement is already gone" — so a
   * second moderator opening a report someone else has already actioned would
   * be offered a remove button for a removed placement, told no Buzz moves,
   * and handed an error when they pressed it.
   */
  isModerator?: boolean;
}) {
  const placement = await dbRead.placement.findFirst({
    where: {
      id: placementId,
      surface: SURFACE,
      OR: isModerator
        ? [{ status: 'approved' }, { status: 'pending' }]
        : [
            { status: 'approved' },
            ...(viewerId
              ? [
                  { status: 'pending' as const, placerId: viewerId },
                  { status: 'pending' as const, ownerId: viewerId },
                ]
              : []),
          ],
    },
    select: {
      id: true,
      createdAt: true,
      resolvedAt: true,
      status: true,
      // Every surface built on this card says something about money — what a
      // decline returns, why a removal is locked, what the owner keeps. All of
      // it is false on a free row, and without this column the client has to
      // infer it from `amount`, which is a number rather than a fact.
      free: true,
      data: true,
      targetId: true,
      ownerId: true,
      placerId: true,
      placer: { select: userWithCosmeticsSelect },
    },
  });

  if (!placement) throw throwNotFoundError('placement: that placement is not available');

  // Read off the placement's own payload rather than joined in the query above:
  // `data` is JSON, so the cosmetic id is not a relation Prisma can follow.
  const data = parseStickerPlacementData(placement.data);
  const cosmeticId = data?.cosmeticId ?? null;

  if (
    !isModerator &&
    (
      await keptOffPlacementIds([{ id: placement.id, targetId: placement.targetId, cosmeticId }])
    ).has(placement.id)
  )
    throw throwNotFoundError('placement: that placement is not available');

  const isParty =
    isModerator ||
    (!!viewerId && (viewerId === placement.ownerId || viewerId === placement.placerId));

  const cosmetic = cosmeticId
    ? await dbRead.cosmetic.findUnique({
        where: { id: cosmeticId },
        select: { id: true, name: true, creator: { select: { id: true, username: true } } },
      })
    : null;

  return {
    id: placement.id,
    // When they placed it, not when it was approved: the question the card
    // answers is who put this here and when, and an owner sitting on a review
    // queue for two days did not change that.
    placedAt: placement.createdAt,
    status: placement.status as PlacementStatus,
    free: placement.free,
    placer: placement.placer,
    comment: data ? visibleStickerComment(data, isParty) ?? null : null,
    /**
     * Whether this viewer owns the content, so the card can offer the controls
     * that belong to the owner. Emitted as the answer rather than as `ownerId`
     * for the caller to compare: the id is not otherwise on this card, and a
     * page that has it will eventually compare it somewhere the server does not.
     */
    viewerIsOwner: !!viewerId && viewerId === placement.ownerId,
    /**
     * Whether the note is currently refused — for the owner whose control it
     * labels and the placer who would otherwise think their note was live.
     *
     * `false` for everyone else rather than the truth. A stranger has nothing to
     * do with the answer, and a hover card that draws no text but says a note
     * was refused tells them a note existed and how the owner judged it, which
     * is the fact withholding the text was protecting.
     */
    commentHidden: isParty && !!data?.commentHidden,
    /**
     * When the owner may take this off, so the button can be disabled with a
     * date rather than refusing after the click. `null` once the lock has run
     * out, for anything not live, and for anyone but the owner — nobody else has
     * a control it explains, and it is the only field here that would tell a
     * stranger when the owner approved. The server refuses independently: this
     * is what the UI says, not what decides it.
     */
    removableAt:
      placement.status === 'approved' && viewerId === placement.ownerId
        ? nextRemovableAt(placement.resolvedAt ?? placement.createdAt)
        : null,
    sticker: cosmetic
      ? {
          id: cosmetic.id,
          name: cosmetic.name,
          // The link, not the ingredients. `username` is nullable — `deleteUser`
          // soft-deletes and nulls it — and a template literal accepts null
          // silently, which is how `/user/null/shop` shipped past a typecheck.
          // Emitting the href means no consumer can build the wrong one, because
          // none of them build one.
          creatorName: cosmetic.creator?.username ?? null,
          shopHref: cosmetic.creator?.username ? `/user/${cosmetic.creator.username}/shop` : null,
        }
      : null,
  };
}

/**
 * Placements whose sticker a moderator has since kept off this image's rating.
 *
 * Hidden rather than removed: no money moves, and unflagging the sticker or
 * re-rating the image brings them back. Only flagged stickers cost an image
 * read, so a page with none makes no database call here.
 */
export async function keptOffPlacementIds(
  rows: { id: number; targetId: number; cosmeticId: number | null }[]
) {
  const cosmeticIds = [...new Set(rows.map((row) => row.cosmeticId).filter(isDefined))];
  if (!cosmeticIds.length) return new Set<number>();

  // Past this pod's L1: a moderator's rating refreshes Redis at once, and hiding the sticker should
  // not wait for another pod's L1 entry to expire.
  const cosmetics = await cosmeticCache.fetch(cosmeticIds, { bypassLocal: true });
  const flagged = rows.filter(
    (row) =>
      row.cosmeticId != null &&
      Flags.intersects(cosmetics[row.cosmeticId]?.flags ?? 0, STICKER_PLACEMENT_RATING_MASK)
  );
  if (!flagged.length) return new Set<number>();

  const images = await dbRead.image.findMany({
    where: { id: { in: [...new Set(flagged.map((row) => row.targetId))] } },
    select: { id: true, nsfwLevel: true },
  });
  const nsfwLevels = new Map(images.map((image) => [image.id, image.nsfwLevel]));

  return new Set(
    flagged
      .filter((row) =>
        isStickerKeptOffImage({
          cosmeticFlags: cosmetics[row.cosmeticId!]?.flags ?? 0,
          imageNsfwLevel: nsfwLevels.get(row.targetId) ?? 0,
        })
      )
      .map((row) => row.id)
  );
}

/**
 * Everyone on the line sees a hung ornament: its row as the listing shows it to a non-party (no note
 * text, `hasComment` only).
 */
export function sendHungOrnament(
  { row, ...hang }: OrnamentHang,
  send: typeof sendOrnamentHung = sendOrnamentHung
) {
  const [placement] = toStickerPlacementViews(parseRows([row]), new Set());
  if (placement) send({ ...hang, placement });
}

/**
 * The rows behind the listing: approved placements on these images, plus the
 * pending ones the viewer is a party to.
 *
 * The pending row is deliberately in the same payload rather than a second call:
 * the placer sees their own submission rendered faint while it waits, and
 * nobody else sees it at all. Splitting it into its own query is how a surface
 * ends up rendering someone else's pending placement on a page that forgot to
 * filter.
 */
async function readStickerPlacementRows({
  imageIds,
  viewerId,
}: {
  imageIds: number[];
  viewerId?: number;
}): Promise<StickerPlacementRow[]> {
  // A pending placement is visible to exactly two people: the one who paid for it, and the one
  // being asked to accept it (`viewerId` as placer or owner). Without both scoped this becomes
  // "everyone sees every pending placement", which is the feature working in reverse.
  return (await listStickerPlacementRows((await loadKyselyDb()).kyselyRead, {
    surface: SURFACE,
    targetType: TARGET_TYPE,
    targetIds: imageIds,
    viewerId,
  })) as StickerPlacementRow[];
}

/** Each row with its `data` parsed ONCE, for both the kept-off check and the listing. */
function parseRows<T extends { data: Prisma.JsonValue }>(rows: T[]) {
  return rows.map((row) => ({ row, data: parseStickerPlacementData(row.data) }));
}

const keptOffInputs = (
  parsed: { row: { id: number; targetId: number }; data: { cosmeticId: number } | null }[]
) =>
  parsed.map(({ row, data }) => ({
    id: row.id,
    targetId: row.targetId,
    cosmeticId: data?.cosmeticId ?? null,
  }));

/**
 * The approved count per image: every approved row not kept off its image.
 *
 * The one counting rule, shared by the count-only read and the combined one, so
 * the two cannot disagree about what a badge says. Deliberately NOT derived from
 * the listing: a row whose `data` no longer parses is dropped from the listing
 * but still counted, and a moderator's listing skips the kept-off filter that
 * the count always applies. Both are long-standing behaviour the badge depends
 * on, and a count read off the listing would change them.
 */
function countApprovedPlacements(
  rows: { id: number; targetId: number; status: string }[],
  keptOff: Set<number>
) {
  const counts: Record<number, number> = {};
  for (const row of rows) {
    if (row.status !== 'approved' || keptOff.has(row.id)) continue;
    counts[row.targetId] = (counts[row.targetId] ?? 0) + 1;
  }
  return counts;
}

function toStickerPlacementViews(
  parsed: ReturnType<typeof parseRows<StickerPlacementRow>>,
  keptOff: Set<number>,
  viewerId?: number,
  /** Rows to list but mark as kept off — a moderator's view of what `keptOff` hides. */
  markedKeptOff: Set<number> = new Set()
): StickerPlacementView[] {
  return parsed.flatMap(({ row, data }) => {
    if (!data || keptOff.has(row.id)) return [];

    const isParty = !!viewerId && (viewerId === row.ownerId || viewerId === row.placerId);

    return [
      {
        id: row.id,
        imageId: row.targetId,
        placerId: row.placerId,
        ownerId: row.ownerId,
        status: row.status as PlacementStatus,
        amount: row.amount,
        free: row.free,
        placedAt: row.createdAt,
        // The note's text is deliberately NOT in the listing, which runs for
        // every image on a feed page — only whether there is one, so an overlay
        // can mark the sticker without the page carrying everyone's comments.
        // The text comes with the hover, from `getStickerPlacementDetail`.
        data: { ...data, comment: undefined, commentHidden: undefined },
        isPending: row.status === 'pending',
        hasComment: !!visibleStickerComment(data, isParty),
        ...(markedKeptOff.has(row.id) ? { keptOff: true as const } : {}),
      },
    ];
  });
}

/**
 * Approved placements for a set of images, plus the viewer's own pending ones.
 *
 * Kept for clients that predate `getStickerPlacementsAndCounts`; a deployed
 * bundle keeps calling it for hours after a release.
 */
export async function getStickerPlacements({
  imageIds,
  viewerId,
  isModerator = false,
}: {
  imageIds: number[];
  viewerId?: number;
  isModerator?: boolean;
}): Promise<StickerPlacementView[]> {
  if (!imageIds.length) return [];

  const parsed = parseRows(await readStickerPlacementRows({ imageIds, viewerId }));
  const keptOff = isModerator
    ? new Set<number>()
    : await keptOffPlacementIds(keptOffInputs(parsed));

  return toStickerPlacementViews(parsed, keptOff, viewerId);
}

/**
 * Every write goes through the schema, but a row that does not (a hand edit, a backfill) would
 * break the player for everyone who opens the video, so a track that fails the rules is dropped.
 */
function isPlayableTrack(track: unknown) {
  try {
    return (
      !!track && typeof track === 'object' && stickerTrackRefusal(track as StickerTrack) === null
    );
  } catch {
    return false;
  }
}

/** For the detail view of one video; the listing never carries tracks. */
export async function getStickerPlacementTracks({
  imageId,
  viewerId,
  isModerator = false,
}: {
  imageId: number;
  viewerId?: number;
  isModerator?: boolean;
}) {
  const rows = (await listPlacementTrackRows((await loadKyselyDb()).kyselyRead, {
    surface: SURFACE,
    targetType: TARGET_TYPE,
    targetId: imageId,
    viewerId,
  })) as { id: number; targetId: number; data: Prisma.JsonValue; track: unknown }[];
  // Same withholding as the listing: only a moderator gets kept-off placements.
  const keptOff = isModerator
    ? new Set<number>()
    : await keptOffPlacementIds(keptOffInputs(parseRows(rows)));
  return rows
    .filter(({ id, track }) => !keptOff.has(id) && isPlayableTrack(track))
    .map(({ id, track }) => ({ id, track: track as StickerTrack }));
}

/** Approved placements per image, for the reaction-bar count. */
export async function getStickerPlacementCounts(imageIds: number[]) {
  if (!imageIds.length) return {} as Record<number, number>;

  // Rows rather than a groupBy, so the count agrees with the listing about
  // placements kept off an image by a moderator flag.
  const rows = (await listApprovedPlacementRows((await loadKyselyDb()).kyselyRead, {
    surface: SURFACE,
    targetType: TARGET_TYPE,
    targetIds: imageIds,
  })) as { id: number; targetId: number; status: string; data: Prisma.JsonValue }[];

  return countApprovedPlacements(rows, await keptOffPlacementIds(keptOffInputs(parseRows(rows))));
}

/**
 * The listing and the approved counts for the same images, from ONE read.
 *
 * Every surface that wants placements also wants the count, and asking for both
 * separately cost two procedure calls and two scans of the same rows. The
 * listing's read already returns every approved row the count would, so the
 * count is taken from it here — under `countApprovedPlacements`, the same rule
 * `getStickerPlacementCounts` uses, so both halves are byte-for-byte what the two
 * separate procedures return for this viewer.
 *
 * The count is still viewer-independent: pending rows are in the read only for
 * the listing, and the counting rule takes approved rows alone.
 */
export async function getStickerPlacementsAndCounts({
  imageIds,
  viewerId,
  isModerator = false,
}: {
  imageIds: number[];
  viewerId?: number;
  isModerator?: boolean;
}): Promise<{ placements: StickerPlacementView[]; counts: Record<number, number> }> {
  if (!imageIds.length) return { placements: [], counts: {} };

  const rows = await readStickerPlacementRows({ imageIds, viewerId });
  const parsed = parseRows(rows);
  const keptOff = await keptOffPlacementIds(keptOffInputs(parsed));

  return {
    // A moderator's listing skips the kept-off filter so they can act on what
    // it hides; their COUNT does not, exactly as the separate procedures behave.
    // Those rows are marked, so removing one does not take it off a count that
    // never included it.
    placements: isModerator
      ? toStickerPlacementViews(parsed, new Set<number>(), viewerId, keptOff)
      : toStickerPlacementViews(parsed, keptOff, viewerId),
    counts: countApprovedPlacements(rows, keptOff),
  };
}

/**
 * Whether the money behind a placement moved, derived from the ledger.
 *
 * `Placement.status` is not consulted, and that is the point: it says the
 * placement was processed, not that anyone was paid. A leg that exhausted its
 * retries leaves a placement reading `approved` with Buzz still in escrow, and a
 * support thread where someone insists a creator was paid is exactly how that
 * surfaces if this reads the column.
 */
export async function getPlacementSettlementStates(
  placementIds: number[],
  viewerId?: number
): Promise<Record<number, PlacementSettlementState>> {
  if (!placementIds.length) return {};

  // Scoped to placements the viewer is actually party to. Without this any
  // signed-in user could enumerate whether an arbitrary placement had paid out
  // — the only read here that returns placement-derived state, so the only one
  // where an unscoped id list means anything.
  const visible = viewerId
    ? await dbRead.placement.findMany({
        where: {
          id: { in: placementIds },
          surface: SURFACE,
          OR: [{ placerId: viewerId }, { ownerId: viewerId }],
        },
        select: { id: true },
      })
    : [];
  const ids = visible.map((row) => row.id);
  if (!ids.length) return {};

  const legs = await dbRead.placementTransaction.findMany({
    where: {
      placementId: { in: ids },
      kind: { notIn: ['holdFee', 'holdPrincipal'] },
      amount: { gt: 0 },
    },
    select: { placementId: true, transactionId: true, attempts: true },
  });

  const states: Record<number, PlacementSettlementState> = Object.fromEntries(
    // No payout legs means nothing was owed — a placement still pending, or one
    // whose escrow never landed. Neither is money in flight.
    ids.map((id) => [id, 'settled' as PlacementSettlementState])
  );

  for (const leg of legs) {
    if (leg.transactionId) continue;
    states[leg.placementId] =
      leg.attempts >= MAX_LEG_ATTEMPTS
        ? 'stalled'
        : states[leg.placementId] === 'stalled'
        ? 'stalled'
        : 'pending';
  }

  return states;
}

// ---------------------------------------------------------------------------
// Owner actions
// ---------------------------------------------------------------------------

type OwnerAction = 'approve' | 'decline' | 'remove';

/**
 * The owner acting on a placement on their own content.
 *
 * `approve` and `decline` settle a pending placement. `remove` is a different
 * operation on a different state — a live placement whose money is already
 * paid — and goes through `removeApprovedSticker`, which explains why.
 */
export async function actOnStickerPlacement({
  placementId,
  action,
  userId,
  isModerator = false,
  hideComment,
}: {
  placementId: number;
  action: OwnerAction;
  userId: number;
  isModerator?: boolean;
  /**
   * Partial approval: take the sticker, refuse the note (Justin's call in the
   * 2026-08-12 review). Carried on the approve rather than left to a second
   * call, so an owner who refuses a note never has a moment where it is live.
   *
   * **`undefined` means "don't touch it", and that is load-bearing.** An owner
   * can already have hidden the note from the hover card while the placement
   * sat pending; defaulting this to `false` would make the ordinary Approve
   * button publish a note they had explicitly refused. Where the two readings
   * disagree, the safe one is the note staying hidden — it is someone else's
   * text on the owner's image, and the owner can put it back in one click.
   */
  hideComment?: boolean;
}) {
  const placement = await dbWrite.placement.findUnique({
    where: { id: placementId },
    select: {
      id: true,
      ownerId: true,
      placerId: true,
      targetId: true,
      amount: true,
      status: true,
      surface: true,
      free: true,
      data: true,
      createdAt: true,
      resolvedAt: true,
    },
  });

  if (!placement || placement.surface !== SURFACE)
    throw throwBadRequestError('placement: that placement no longer exists');
  if (placement.ownerId !== userId && !isModerator)
    throw throwAuthorizationError('placement: that placement is not on your content');

  if (action === 'remove' && placement.status !== 'approved')
    throw throwBadRequestError('placement: only a live placement can be removed');
  if (action !== 'remove' && placement.status !== 'pending')
    throw throwBadRequestError('placement: that placement has already been actioned');

  if (action === 'remove') return removeApprovedSticker({ placement, userId, isModerator });

  // The image may have been rated, or the sticker flagged, since it was placed.
  // Nobody can approve it then, so declining it is not the owner's judgement and
  // takes no fee — the same waiver the remix gallery gives an unshowable host.
  const keptOff = await isPendingStickerKeptOff(placement);
  if (action === 'approve' && keptOff)
    throw throwBadRequestError(
      "This sticker can no longer go on this image, so it can't be approved. Declining it costs the placer no fee."
    );

  // Before the settle, so a refused note is never live for the window between
  // the two writes.
  if (action === 'approve' && hideComment !== undefined)
    await hideStickerComment(placement, hideComment);

  const { settled } = await settlePlacement({
    placementId,
    action: action === 'approve' ? 'approve' : keptOff ? 'declineUnshowableHost' : 'decline',
    actorId: userId,
    payout: 'background',
  });

  return { settled };
}

async function isPendingStickerKeptOff(placement: { targetId: number; data: unknown }) {
  const cosmeticId = parseStickerPlacementData(placement.data)?.cosmeticId;
  if (!cosmeticId) return false;

  const [row] = await dbWrite.$queryRaw<{ flags: number; imageNsfwLevel: number }[]>`
    SELECT ${stickerImageEligibilityColumns(placement.targetId)}
    FROM "Cosmetic" c
    WHERE c.id = ${cosmeticId}
  `;
  return !!row && isKeptOffRow(row);
}

type ActionablePlacement = {
  id: number;
  ownerId: number;
  status: string;
  free: boolean;
  data: unknown;
  createdAt: Date;
  resolvedAt: Date | null;
};

/**
 * The owner taking a live sticker off, once it has been up for its week.
 *
 * **Not `settlePlacement`, which cannot do this.** That claims its transition
 * with `WHERE status = 'pending'`, so an approved row matches nothing: the
 * removal reported success, moved no money and left the sticker exactly where it
 * was. The direct write is the same one `removePlacementByModerator` and the
 * remix gallery already use for a live row, and reusing their shape is what
 * stops a third meaning of "removed" existing.
 *
 * No money moves, which is the whole reason for the lock. Approval already paid
 * the owner, and a removal that refunded would let them bank the Buzz and wipe
 * the sticker before anyone saw it — indistinguishable from an honest removal,
 * and it costs the placer everything they paid. So the sticker stays up for a
 * week and then comes off for free, rather than coming off at once for a refund
 * the owner controls the timing of.
 */
async function removeApprovedSticker({
  placement,
  userId,
  isModerator,
}: {
  placement: ActionablePlacement;
  userId: number;
  isModerator: boolean;
}) {
  // A moderator acting on someone else's content is a takedown, not an owner
  // decision. An owner who also happens to be a moderator is still the owner —
  // the exemption follows the role being exercised, not the account.
  const isModeratorTakedown = isModerator && placement.ownerId !== userId;

  if (!isModeratorTakedown) {
    // Falls back to `createdAt` rather than skipping the check when `resolvedAt`
    // is absent. Gating on the column being set fails OPEN: a hand-seeded row,
    // or anything predating the approval path writing it, could be removed
    // immediately — the exact case the lock exists to prevent. `createdAt` is
    // never null, so there is always a time to measure from.
    const removableAt = stickerRemovableAt(placement.resolvedAt ?? placement.createdAt);
    if (removableAt > new Date())
      throw throwBadRequestError(
        `placement: this sticker can be removed from ${removableAt.toISOString()}. ${
          placement.free
            ? // Nobody paid for a free row, so the paid path's reason is simply
              // untrue here — and a stated reason that is false is worse than a
              // shorter one, because it is what a support answer repeats. The
              // week itself is unchanged: Justin's call, 2026-08-17, on the
              // grounds that accepting is the commitment whatever it cost.
              'Accepting a sticker is a commitment to keep it up for a week.'
            : 'Someone paid to place it, so it stays up for a week after you accept it.'
        }`
      );
  }

  const { count } = await dbWrite.placement.updateMany({
    where: { id: placement.id, status: 'approved' },
    data: {
      status: 'removed',
      removedBy: isModeratorTakedown ? 'moderator' : 'owner',
      // Not `resolvedAt`/`resolvedById`: those record who approved it, and
      // overwriting them here would destroy the approval trail.
      takenDownAt: new Date(),
      takenDownById: userId,
    },
  });
  if (count > 0) void onPlacementsTakenDown([placement.id]);

  return { settled: count > 0 };
}

/**
 * Writes the note's hidden flag, preserving the rest of the payload.
 *
 * Read-modify-write rather than a JSON path update because `data` is the
 * surface's whole payload — position, scale, rotation, the cosmetic id — and a
 * client-supplied replacement would let an owner move someone's sticker while
 * refusing their note.
 */
async function hideStickerComment(placement: { id: number; data: unknown }, hidden: boolean) {
  if (!isStickerPlacementData(placement.data)) return;
  const data = placement.data as StickerPlacementData;
  // Nothing to hide and nothing to say about it. Writing the flag anyway would
  // put `commentHidden` on placements that never carried a note, which reads as
  // a refusal that never happened.
  if (!data.comment) return;

  await dbWrite.placement.update({
    where: { id: placement.id },
    data: { data: { ...data, commentHidden: hidden } },
  });
}

/**
 * The owner changing their mind about a note after the fact, either way.
 *
 * Unlocked, unlike removing the sticker: the week protects what the placer paid
 * for, which is the placement. The note came with it and is the owner's to
 * refuse at any time — and being able to put one back is what makes hiding a
 * safe first move on something ambiguous.
 */
export async function setStickerCommentHidden({
  placementId,
  hidden,
  userId,
  isModerator = false,
}: {
  placementId: number;
  hidden: boolean;
  userId: number;
  isModerator?: boolean;
}) {
  const placement = await dbWrite.placement.findUnique({
    where: { id: placementId },
    select: { id: true, ownerId: true, surface: true, data: true },
  });

  if (!placement || placement.surface !== SURFACE)
    throw throwBadRequestError('placement: that placement no longer exists');
  if (placement.ownerId !== userId && !isModerator)
    throw throwAuthorizationError('placement: that placement is not on your content');

  await hideStickerComment(placement, hidden);

  return { hidden };
}

/**
 * The owner's review queue: everything pending across all of their content.
 *
 * Carries the image and the placer with it, because the queue's whole job is
 * deciding without leaving — a list of ids would send someone to eleven pages to
 * answer eleven placements.
 *
 * Pages, because escrow sits behind every entry: an owner who saw the first 50
 * and nothing else had the rest expire without ever being offered the choice.
 */
export async function getPendingStickerPlacements({
  ownerId,
  limit = PLACEMENT_QUEUE_PAGE_SIZE,
  cursor,
  domainLevels,
  viewerLevels,
}: {
  ownerId: number;
  limit?: number;
  cursor?: string | null;
  /** Levels this domain may serve. Rows above it come back without their asset. */
  domainLevels: number;
  /** The viewer own band. Marked on each row, never filtered on. */
  viewerLevels: number;
}) {
  const rows = await dbRead.placement.findMany({
    where: {
      surface: SURFACE,
      ownerId,
      status: 'pending',
      ...placementQueueKeyset(parsePlacementQueueCursor(cursor)),
    },
    select: {
      id: true,
      targetId: true,
      placerId: true,
      amount: true,
      // The queue's decline confirmation states what a decline costs, which is a
      // different sentence on a free row — and a bulk selection can hold both
      // kinds, so the caller needs it per row rather than per page.
      free: true,
      data: true,
      track: true,
      createdAt: true,
      expiresAt: true,
      placer: { select: { id: true, username: true, image: true } },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: limit + 1,
  });

  // Read off the row the page ends on, before the unparseable ones are dropped
  // below. Taking it from what is returned would hand back a cursor pointing at
  // an earlier row, and everything between the two would be served twice.
  const page = rows.slice(0, limit);
  const nextCursor = rows.length > limit ? encodePlacementQueueCursor(page[page.length - 1]) : null;

  // `nsfwLevel` is not decoration here: without it this payload cannot express
  // the domain ceiling at all, and the queue deliberately sends no browsing
  // level — so it was an image listing with nothing between an above-ceiling
  // asset and a SFW client.
  const images = await dbRead.image.findMany({
    where: { id: { in: page.map((row) => row.targetId) } },
    select: {
      id: true,
      url: true,
      name: true,
      width: true,
      height: true,
      type: true,
      metadata: true,
      nsfwLevel: true,
    },
  });
  const byId = new Map(images.map((image) => [image.id, image]));

  const items = page.flatMap(({ track, ...row }) => {
    const data = parseStickerPlacementData(row.data);
    if (!data) return [];

    return [
      {
        ...row,
        data,
        moving: isPlayableTrack(track),
        // The image is the owner's own upload, so nothing is filtered out here.
        // Dropping the row would take the approve/decline with it and the escrow
        // would expire unanswered — withheld, not hidden.
        image: toQueueImage(byId.get(row.targetId), domainLevels, viewerLevels),
      },
    ];
  });

  return { items, nextCursor };
}

/**
 * The other direction: stickers YOU have placed on other people's work.
 *
 * The twin of the owner queue above, and of the remix gallery's sent list. It
 * carries approved rows as well as pending ones because "where did my sticker
 * end up" is the question it answers — a list of only what is still waiting
 * would go empty the moment a placement succeeded.
 *
 * The target image belongs to someone else, so unlike the owner queue it is
 * fetched under the same visibility rules the public feed applies: a placement
 * whose host was unpublished or taken down keeps its row, without its picture.
 */
export async function getMyStickerPlacements({
  placerId,
  limit = STICKER_PLACEMENT_QUEUE_LIMIT,
  domainLevels,
  viewerLevels,
}: {
  placerId: number;
  limit?: number;
  /** Levels this domain may serve. Rows above it come back without their asset. */
  domainLevels: number;
  /** The viewer's own band. Marked on each row, never filtered on. */
  viewerLevels: number;
}) {
  const rows = await dbRead.placement.findMany({
    where: { surface: SURFACE, placerId, status: { in: ['pending', 'approved'] } },
    select: {
      id: true,
      targetId: true,
      ownerId: true,
      status: true,
      amount: true,
      // A free row moves no Buzz, so the list has to be able to say that
      // instead of reporting the zero its `amount` carries.
      free: true,
      data: true,
      track: true,
      createdAt: true,
      expiresAt: true,
      owner: { select: { id: true, username: true, image: true } },
    },
    orderBy: { createdAt: 'desc' },
    take: limit,
  });

  // The host is another creator's image, so it has to clear the public rules
  // rather than being sent because the placer paid to be on it.
  const images = rows.length
    ? await dbRead.image.findMany({
        where: {
          id: { in: [...new Set(rows.map((row) => row.targetId))] },
          ...publishedPlacementImageWhere(),
        },
        select: placementImageSelect,
      })
    : [];
  const byId = new Map(images.map((image) => [image.id, image]));

  return rows.flatMap(({ track, ...row }) => {
    const data = parseStickerPlacementData(row.data);
    if (!data) return [];

    return [
      {
        ...row,
        data,
        moving: isPlayableTrack(track),
        image: toQueueImage(byId.get(row.targetId), domainLevels, viewerLevels),
      },
    ];
  });
}

/**
 * Acting on several at once.
 *
 * Loops the same single-placement path rather than growing a bulk one that talks
 * to the ledger itself. A second route to a state that already has rules is
 * where every defect in this feature has come from, and "it is the same thing
 * but faster" is exactly how the two drift.
 *
 * Failures are collected rather than thrown: one placement whose payout leg is
 * having a bad day must not silently drop the other nine the owner just
 * actioned.
 */
export async function actOnStickerPlacements({
  placementIds,
  action,
  userId,
  isModerator = false,
  hideComment,
}: {
  placementIds: number[];
  action: OwnerAction;
  userId: number;
  isModerator?: boolean;
  /** `undefined` leaves each note as it is — see `actOnStickerPlacement`. */
  hideComment?: boolean;
}) {
  const failed: number[] = [];
  let settled = 0;
  const startedAt = Date.now();

  for (const placementId of placementIds) {
    try {
      const result = await actOnStickerPlacement({
        placementId,
        action,
        userId,
        isModerator,
        hideComment,
      });
      if (result.settled) settled++;
    } catch (error) {
      failed.push(placementId);
      logToAxiom({
        name: 'sticker-placement',
        type: 'error',
        message: 'bulk action could not settle a placement',
        placementId,
        action,
        error: (error as Error).message,
      });
    }
  }

  logToAxiom({
    name: 'sticker-placement',
    type: 'info',
    message: 'owner action on placements',
    action,
    count: placementIds.length,
    failed: failed.length,
    payload: { settled },
    durationMs: Date.now() - startedAt,
  });

  return { considered: placementIds.length, settled, failed };
}
