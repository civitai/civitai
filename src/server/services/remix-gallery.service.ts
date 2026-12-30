import { Prisma } from '@prisma/client';
import { TRPCError } from '@trpc/server';
import type { MediaType } from '~/shared/utils/prisma/enums';
import { Availability, MetricTimeframe } from '~/shared/utils/prisma/enums';
import { ImageSort, NsfwLevel } from '~/server/common/enums';
import type { SessionUser } from '~/types/session';
import { dbRead, dbWrite } from '~/server/db/client';
import { loadKyselyDb } from '~/server/db/kyselyDb.lazy';
import { isPgInt4, queryPrismaSql } from '~/server/db/prisma-sql-kysely';
import {
  bustRemixGalleryHosts,
  getRemixGalleryHostsWithEntries,
  REMIX_GALLERY_SURFACE,
  REMIX_GALLERY_TARGET_TYPE,
} from '~/server/services/remix-gallery-hosts.cache';
import { readViewerPendingPlacementsViaKysely } from '~/server/services/hot-reads-3.reads';
import { logToAxiom } from '~/server/logging/client';
import { remixAcceptReward } from '~/server/rewards/active/remixAccept.reward';
import { getAllImages } from '~/server/services/image.service';
import {
  createFreePlacement,
  getFreePlacementAllowance,
  hasUsedFreePlacementOn,
} from '~/server/services/free-placement.service';
import { countPlacements } from '@civitai/db-queries/placement';
import {
  freePlacementsTodayWhere,
  TEAM_WAIVER,
  teamWaivedWhere,
} from '~/server/services/placement-count-predicates';
import { holdPlacementEscrow, settlePlacement } from '~/server/services/placement-escrow.service';
import { assertCanPlace } from '~/server/services/placement-moderation.service';
import { onPlacementsTakenDown } from '~/server/events/points/hooks';
import { findTeamRemixWaiver } from '~/server/events/team-remix-waiver';
import { getPlacementConfig } from '~/server/services/placement.service';
import { resolvePlacementSpaceFor } from '~/server/services/placement-space.service';
import type { Viewer } from '~/server/services/storyline.service';
import {
  getViewerExcludedIds,
  storyLevelSql,
  storylineCeilingSql,
  storylineRootVisibleSql,
} from '~/server/services/storyline.service';
import { userWithCosmeticsSelect } from '~/server/selectors/user.selector';
import {
  imageNotRestrictedSql,
  imageRestrictedSql,
  imageReviewedSql,
  hasBlockMarkerSql,
} from '~/server/common/image-visibility';
import type { QueueImage as SharedQueueImage } from '~/server/utils/queue-image';
import { toQueueImage } from '~/server/utils/queue-image';
import {
  isPrismaUniqueViolation,
  throwAuthorizationError,
  throwBadRequestError,
  throwNotFoundError,
} from '~/server/utils/errorHandling';
import type { MediaViewer } from '~/server/utils/image-media-visibility';
import {
  assertImageMediaVisible,
  imageMediaVisibleColumn,
  imageMediaVisibleFields,
  mediaVisibleImageIds,
} from '~/server/utils/image-media-visibility';
import type { BuzzSpendType } from '~/shared/constants/buzz.constants';
import { onlySelectableLevels } from '~/shared/constants/browsingLevel.constants';
import {
  declineFeeAmount,
  encodePlacementQueueCursor,
  freePlacementDayStart,
  parsePlacementQueueCursor,
  PLACEMENT_QUEUE_PAGE_SIZE,
  PLACEMENT_SURFACES,
  splitPlacementPayment,
} from '~/shared/utils/placement';
import type { RemixGalleryPlacementData } from '~/shared/utils/remix-gallery';
import {
  isRemixGalleryPlacementData,
  paidSubmissionOpen,
  REMIX_GALLERY_MAX_PENDING_PER_OWNER,
  REMIX_GALLERY_MAX_PINNED,
  REMIX_GALLERY_DEFAULT_CONTENT_RULE,
  REMIX_GALLERY_MINOR_HOST_MAX_LEVEL,
  REMIX_GALLERY_PAGE_SIZE,
  REMIX_GALLERY_QUEUE_LIMIT,
  remixGalleryBlockedByMinorHost,
  remixGalleryContentRule,
  remixGalleryLevelAllowed,
  remixGalleryMaxSubmissionLevel,
  remixGalleryRemovableAt,
  remixGalleryShuffleSeed,
} from '~/shared/utils/remix-gallery';
import { isRestrictedImage } from '~/shared/utils/restricted-image';

const SURFACE = REMIX_GALLERY_SURFACE;
const TARGET_TYPE = REMIX_GALLERY_TARGET_TYPE;

type SubmissionImage = {
  id: number;
  userId: number;
  nsfwLevel: number;
  modelRestricted: boolean;
  minor: boolean;
  poi: boolean;
  tosViolation: boolean;
  ingestion: string;
  needsReview: string | null;
  publishedAt: Date | null;
  remixOfId: number | null;
  sourceImageIds: number[] | null;
};

/**
 * The ids the server verified this image was generated from.
 *
 * One definition, used by the mutation that decides and by the listing that
 * offers — because "is this a remix of that" has to mean the same thing in both
 * or the picker offers what the claim refuses.
 *
 * ⚠️ Not interchangeable with a bare `@>` containment test on the raw JSON, which
 * is what a second copy naturally becomes. `'7'::jsonb @> '7'::jsonb` is true
 * (scalar containment is equality), so a non-array value would read as a match
 * where this yields `[]`; an array of strings goes the other way, matching here
 * after the cast and not there. They agree today only because
 * `sanitizeProvenance` happens to write an integer array.
 *
 * Parameterised by alias rather than written twice, for the reason `hostIsMinor`
 * is: a hand-written duplicate is exactly the shape that drifts silently.
 */
const sourceImageIdsSql = (alias = 'i') => {
  const t = Prisma.raw(`"${alias}"`);
  return Prisma.sql`ARRAY(
    SELECT (value #>> '{}')::int
    FROM jsonb_array_elements(
      CASE
        WHEN jsonb_typeof(${t}.meta -> 'extra' -> 'sourceImageIds') = 'array'
        THEN ${t}.meta -> 'extra' -> 'sourceImageIds'
        ELSE '[]'::jsonb
      END
    )
  )`;
};

/**
 * The old-standard provenance field, as an int, or NULL when it is not one.
 *
 * `sanitizeProvenance` strips `provenance` and `sourceImageIds` from `meta.extra`
 * but carries `remixOfId` through from client-authored meta unchanged, so a bare
 * `::int` raises `invalid input syntax for type integer` on any non-numeric value
 * and 500s whatever read it before a single refusal runs. Junk must read as no
 * old-standard source.
 *
 * Parameterised by alias rather than written twice, for the same reason
 * `sourceImageIdsSql` is: this guard existed in one of its two readers for a
 * while, and a hand-written duplicate is exactly the shape that drifts.
 */
const remixOfIdSql = (alias = 'i') => {
  const t = Prisma.raw(`"${alias}"`);
  const raw = Prisma.sql`${t}.meta -> 'extra' ->> 'remixOfId'`;
  // Digits alone are not enough, and NEITHER IS A BIGINT BOUND ON ITS OWN.
  // '99999999999' matches `^[0-9]+$` and overflows `::int`; a 21-digit string
  // matches it too and overflows the `::bigint` written to catch the first case,
  // which is the same 500 one range further up. `{1,10}` is what makes the inner
  // cast total: ten digits is at most 9999999999, comfortably inside bigint, and
  // it still admits every legal id including 2147483647 itself, so a real id at
  // the ceiling is never silently dropped to NULL.
  //
  // 🔴 NESTED, not `AND`. Postgres does not guarantee evaluation order for AND
  // and may evaluate either side first, so the cast could still run on text the
  // regex was meant to exclude. CASE does guarantee its conditions run in order,
  // and that is the only reason the inner cast is safe.
  return Prisma.sql`CASE
    WHEN ${raw} ~ '^[0-9]{1,10}$' THEN
      CASE WHEN (${raw})::bigint <= 2147483647 THEN (${raw})::int END
  END`;
};

/**
 * The submitted image, from the primary, with everything the refusals need.
 *
 * `dbWrite` rather than a replica for the same reason `assertCanPlace` uses it:
 * these decide a mutation, and a rating raised or a takedown committed seconds
 * ago must refuse rather than be filtered out one render later.
 */
async function loadSubmissionImage(imageId: number): Promise<SubmissionImage> {
  const [row] = await dbWrite.$queryRaw<SubmissionImage[]>`
    SELECT i.id, i."userId", i."nsfwLevel", i."modelRestricted", i.minor, i.poi, i."tosViolation",
           i.ingestion::text AS ingestion, i."needsReview",
           p."publishedAt",
           ${remixOfIdSql()} AS "remixOfId",
           ${sourceImageIdsSql()} AS "sourceImageIds"
    FROM "Image" i
    LEFT JOIN "Post" p ON p.id = i."postId"
    WHERE i.id = ${imageId}
  `;

  if (!row) throw throwBadRequestError('remix gallery: that image no longer exists');
  return row;
}

/**
 * Names a ceiling rather than the host's flag. The flag is a moderation state of
 * someone else's image and the submitter has no business reading it off an error.
 */
const MINOR_HOST_REFUSAL =
  'remix gallery: this image only accepts submissions rated PG-13 or below';

/**
 * The host image's rating and minor flag, from the primary for the same reason
 * `loadSubmissionImage` is.
 *
 * The flag is loaded here rather than at the call sites so no submission path
 * can decide a rating without it — `remixGalleryLevelAllowed` requires it.
 */
async function loadHostImage(hostImageId: number) {
  const [row] = await dbWrite.$queryRaw<{ nsfwLevel: number; minor: boolean; showable: boolean }[]>`
    SELECT i."nsfwLevel", ${hostIsMinor()} AS minor, ${hostIsShowable()} AS showable
    FROM "Image" i WHERE i.id = ${hostImageId}
  `;

  if (!row) throw throwBadRequestError('remix gallery: that image no longer exists');
  return row;
}

export type CreateRemixGallerySubmission = {
  placerId: number;
  /** The request `placerId` comes from: the host must be an image it may open and see. */
  viewer: MediaViewer;
  /** The image whose gallery is being submitted to. */
  hostImageId: number;
  /** The image being submitted into it. */
  imageId: number;
  /** What the submitter was shown. Refused if the owner has moved it since. */
  expectedPrice?: number;
  /**
   * Spend the placer's daily free placement instead of Buzz. Allowed only for a
   * remix this server itself resolved as derived from the host image.
   */
  free?: boolean;
  /**
   * Ask for an event's team waiver instead of paying. Allowed only for a remix
   * this server resolved as derived from the host image, and only when
   * `findTeamRemixWaiver` finds one for this placer, owner and host.
   */
  teamWaiver?: boolean;
  /**
   * The domain's currency, decided at the router from the request's own feature
   * flags rather than anything the client sends — a client-supplied currency
   * would let a request on one domain spend the other's Buzz.
   */
  spendType: BuzzSpendType;
};

/**
 * Why an unverified remix cannot be submitted free.
 *
 * Names the alternative rather than only the refusal: paying is what buys a slot
 * in someone's review queue when the server cannot tell that the submission came
 * from their image, and a bare "not eligible" reads as a bug on a remix the
 * submitter knows they made.
 *
 * It does not say the submission "is not a remix" — an off-site remix is a real
 * remix that carries no signal, and calling it otherwise is both wrong and an
 * accusation.
 */
const FREE_NEEDS_VERIFIED_REFUSAL =
  'remix gallery: free submissions are for remixes made from this image on-site, which is something we can check. Submit this one with Buzz instead.';

const TEAM_WAIVER_NEEDS_VERIFIED_REFUSAL =
  'remix gallery: free team remixes are for remixes made from this image on-site, which is something we can check. Submit this one with Buzz instead.';

const TEAM_WAIVER_REFUSAL =
  "remix gallery: this remix isn't free for your team. You both need to have joined the same team, and the image needs to be wearing a team hat.";

/**
 * Submits an image into someone's remix gallery, charging the owner's price.
 *
 * Ordering matches `createStickerPlacement` and for the same reason: the row has
 * to exist before the escrow can reference it, so anything that throws after the
 * row exists expires it rather than deleting it — expiry refunds both holds
 * through real refunds of real holds, and `holdPlacementEscrow` has already
 * stamped a deadline, so the sweep reaches the row even if the compensating
 * settle also fails.
 *
 * Nothing here consumes an inventory item; unlike a sticker, the thing being
 * placed is content the submitter already owns. That is also why the free path
 * below has no unwind: there is no second write to fail after the row exists.
 */
export async function createRemixGallerySubmission(
  {
    placerId,
    viewer,
    hostImageId,
    imageId,
    expectedPrice,
    free = false,
    teamWaiver = false,
    spendType,
  }: CreateRemixGallerySubmission,
  { assertHostVisible = assertImageMediaVisible } = {}
) {
  if (hostImageId === imageId)
    throw throwBadRequestError('remix gallery: an image cannot be submitted to its own gallery');

  // Before the space is read, so a host the submitter cannot open answers as a missing image
  // rather than with its gallery settings. Its owner is refused below either way.
  await assertHostVisible(viewer, hostImageId).catch((error: unknown) => {
    if (error instanceof TRPCError && error.code === 'NOT_FOUND')
      throw throwNotFoundError('remix gallery: that image no longer exists');
    throw error;
  });

  const space = await resolvePlacementSpaceFor({
    surface: SURFACE,
    targetType: TARGET_TYPE,
    targetId: hostImageId,
  });

  if (space.mode === 'off')
    throw throwBadRequestError('remix gallery: this creator is not accepting submissions here');
  // `auto` is not offered for this surface and the space service refuses to
  // store it, but a row written before that rule existed would still read back
  // here. Refusing on the mutation is the guard; the settings picker is not.
  if (space.mode !== 'review')
    throw throwBadRequestError('remix gallery: submissions to this gallery need review');

  if (space.ownerId === placerId)
    throw throwBadRequestError('remix gallery: you cannot submit to your own gallery');

  const submission = await loadSubmissionImage(imageId);
  if (submission.userId !== placerId)
    throw throwAuthorizationError('remix gallery: you can only submit your own images');
  // A draft is accepted. The submitter pays here, from the post editor, before
  // the post is published — so "not published yet" and "still scanning" are
  // states this has to WAIT on rather than refuse. `pendingReadiness` below is
  // what defers the checks that need a finished image, and the row stays
  // invisible to the owner meanwhile because the queue selects on
  // `queueImageIsListable`.
  //
  // 🔴 This is deliberately NOT a general relaxation. Every refusal below is a
  // moderation VERDICT — a decision already made about the image — and none of
  // them can turn into a pass by waiting. Only the two states that resolve on
  // their own are deferred. Do not extend this to the flags underneath it: see
  // `no-unverified-provenance-write` for the adjacent rule about trusting
  // unfinished state.
  // 🔴 Refused HERE, above `pendingReadiness`, and not by being excluded from it.
  // Excluding `Blocked` from the deferral only decides which of two bad outcomes
  // a charged submission gets: a draft short-circuits on `!publishedAt` and is
  // refunded minutes later, and a published one gets no `awaitingReadiness`
  // marker at all — so the readiness pass never sees it, `queueImageIsListable`
  // hides it from the owner, and it expires 48h later with no notification.
  // `Blocked` is a terminal verdict; the only outcome that is not a charge for
  // something undeliverable is refusing before any money moves.
  if (submission.ingestion === 'Blocked')
    throw throwBadRequestError('remix gallery: that image cannot be submitted');

  const pendingReadiness = !submission.publishedAt || submission.ingestion !== 'Scanned';

  // Not creator preferences, so they are refused under either content rule.
  if (
    submission.tosViolation ||
    submission.minor ||
    submission.poi ||
    isRestrictedImage(submission)
  )
    throw throwBadRequestError('remix gallery: that image cannot be submitted');
  // `needsReview` is a verdict on a SCANNED image, so it refuses. On an unscanned
  // one it is simply not set yet, and `startReadyRemixSubmissionClocks` applies
  // the same rule before it admits the row — without that, submitting EARLY
  // would walk past a gate that submitting late enforces.
  if (!pendingReadiness && submission.needsReview)
    throw throwBadRequestError('remix gallery: that image is still being reviewed');

  const host = await loadHostImage(hostImageId);
  if (!host.showable)
    throw throwBadRequestError('remix gallery: this image cannot show a gallery right now');

  const rule = remixGalleryContentRule(space.settings);
  // An unscanned image has `nsfwLevel` 0, which every rule reads as "no rating
  // yet" and refuses. That is the right answer for a finished image and the
  // wrong one for an unfinished one, so the comparison waits until there is a
  // rating to compare — the readiness pass makes it, and refunds if it fails.
  if (
    !pendingReadiness &&
    !remixGalleryLevelAllowed({
      rule,
      submissionLevel: submission.nsfwLevel,
      hostLevel: host.nsfwLevel,
      hostMinor: host.minor,
    })
  )
    throw throwBadRequestError(
      remixGalleryBlockedByMinorHost({
        submissionLevel: submission.nsfwLevel,
        hostMinor: host.minor,
      })
        ? MINOR_HOST_REFUSAL
        : rule === 'any'
        ? 'remix gallery: that image has no rating yet'
        : "remix gallery: this creator only accepts submissions rated at or below their image's rating"
    );

  // The server's own answer, from ids `sanitizeProvenance` wrote — a submitter
  // cannot assert this by editing their image's meta. It is what the free path
  // is gated on, so where it comes from decides whether that gate is real.
  const derivedFromHost = submission.sourceImageIds?.includes(hostImageId) ?? false;

  // Refused here, on the mutation, and deliberately not only by hiding the free
  // option: a listing that filters is not a mutation that refuses, and this one
  // decides whether someone gets into a creator's review queue without paying.
  if (free && !derivedFromHost) throw throwBadRequestError(FREE_NEEDS_VERIFIED_REFUSAL);

  // The same verified-remix gate as free, for the same reason: without a price,
  // nothing else stops arbitrary media from entering the owner's review queue.
  if (teamWaiver && free)
    throw throwBadRequestError('remix gallery: a submission is either free or team-waived');
  if (teamWaiver && !derivedFromHost)
    throw throwBadRequestError(TEAM_WAIVER_NEEDS_VERIFIED_REFUSAL);
  const waiver = teamWaiver
    ? await findTeamRemixWaiver({ placerId, ownerId: space.ownerId, hostImageId })
    : null;
  if (teamWaiver && !waiver) throw throwBadRequestError(TEAM_WAIVER_REFUSAL);

  const data = {
    imageId,
    remixOfId: submission.remixOfId,
    // Only when true, so an ordinary submission's payload is unchanged and no
    // existing row reads as awaiting anything.
    ...(pendingReadiness ? { awaitingReadiness: true } : {}),
    // Present only when the server itself resolved this host image as an input
    // to the generation. Left off rather than set false: "made elsewhere" and
    // "no signal" are the same state, and the owner-review UI must keep saying
    // nothing about either.
    ...(derivedFromHost ? { derivedFromHost: true } : {}),
  } satisfies RemixGalleryPlacementData;

  // Before the branch, so a free submission cannot occupy a second slot of the
  // same gallery with the same picture — `createFreePlacement` bounds free rows
  // per placer and per target, which is a different question from this one.
  await assertNotAlreadySubmitted({ hostImageId, imageId });

  // Every remaining refusal — mode, self-placement, `assertCanPlace`, the
  // per-owner pending cap — is made by `createFreePlacement` under its lock, in
  // the same transaction as the insert. Repeating them here would be a second
  // creation route with the checks bolted on the outside.
  //
  // No settle afterwards, and that is checked rather than assumed: `auto` is
  // refused for this surface where a space is stored (`placementSpaceSchema`),
  // where a submission is made (above), and by `createFreePlacement` itself
  // against `allowedModes`. So a free submission here is always pending and
  // always the owner's to answer.
  if (free || waiver) {
    const created = await createFreePlacement({
      surface: SURFACE,
      targetType: TARGET_TYPE,
      targetId: hostImageId,
      placerId,
      data,
      teamWaiver: waiver ? { perDay: waiver.perDay } : undefined,
    }).catch(asDuplicateRefusal);
    // The host now has a placement: drop its cached "no entries" (remix-gallery-hosts.cache).
    await bustRemixGalleryHosts([hostImageId]);
    return created;
  }

  // Every rule from here down is the paid path's, which is why none of them is
  // reached above. The floor in particular exists because the price is this
  // surface's only spam gate — nothing verifies that a *paid* submission is
  // really a remix — and a free one is gated on the server having verified
  // exactly that, plus the creator's slots and the placer's daily allowance.
  // Refusing a free submission because a legacy row is priced at 40 would refuse
  // it for a reason that does not apply to it.
  if (space.price == null)
    throw throwBadRequestError('remix gallery: this creator has not set a price yet');

  // `setPlacementSpace` refuses to write a price below the floor, but it lets an
  // existing lower one be carried, so a row predating the rule still reads back
  // here. Refused rather than rounded up: charging more than the number the
  // submitter was shown is the thing `expectedPrice` exists to prevent.
  if (space.price < PLACEMENT_SURFACES[SURFACE].serverMinPrice)
    throw throwBadRequestError('remix gallery: this gallery is not priced for submissions');

  // Refused rather than charged. The client can only check affordability against
  // the number it rendered, so charging a price the submitter never saw is a
  // spend without consent — and an owner can move their price at any time.
  if (expectedPrice != null && expectedPrice !== space.price)
    throw throwBadRequestError(
      `remix gallery: the price changed to ${space.price} Buzz while you were deciding`
    );

  await assertCanPlace({ ownerId: space.ownerId, placerId });

  const pending = await dbWrite.placement.count({
    where: { surface: SURFACE, ownerId: space.ownerId, placerId, status: 'pending' },
  });
  if (pending >= REMIX_GALLERY_MAX_PENDING_PER_OWNER)
    throw throwBadRequestError(
      'remix gallery: you already have the maximum submissions waiting with this creator'
    );

  const placement = await dbWrite.placement
    .create({
      data: {
        surface: SURFACE,
        targetType: TARGET_TYPE,
        targetId: hostImageId,
        ownerId: space.ownerId,
        placerId,
        // No seller: nobody sold the submitted image, so the surface's seller
        // share is zero and the owner takes the remainder after the platform cut.
        sellerId: null,
        amount: space.price,
        status: 'pending',
        data,
      },
      select: { id: true },
    })
    .catch(asDuplicateRefusal);
  // The host now has a placement: drop its cached "no entries" (remix-gallery-hosts.cache). Before
  // the escrow, whose failure expires the row rather than deleting it, so the host keeps it.
  await bustRemixGalleryHosts([hostImageId]);

  try {
    await holdPlacementEscrow({
      placementId: placement.id,
      placerId,
      surface: SURFACE,
      amount: space.price,
      spendType,
    });
  } catch (error) {
    await settlePlacement({ placementId: placement.id, action: 'expire' }).catch((settleError) =>
      logToAxiom({
        name: 'remix-gallery',
        type: 'error',
        message: 'compensating settle failed; escrow may be held for a rejected submission',
        placementId: placement.id,
        error: settleError instanceof Error ? settleError.message : String(settleError),
      })
    );
    throw error;
  }

  return placement;
}

/**
 * One image may sit in one gallery once, pending or live.
 *
 * Without this a submitter can pay repeatedly to occupy several slots of the
 * same gallery with the same picture, which is the cheapest way to defeat the
 * rotation — and, on decline, the cheapest way to hand the owner repeated fees
 * for the same decision.
 */
/**
 * `assertNotAlreadySubmitted` is a READ, and both inserts below it happen later
 * with nothing holding the gap — so two concurrent submits of the same image both
 * pass it. The unique partial index `Placement_surface_target_image_live_key` is
 * what actually enforces the rule. This only restores the message that guard
 * would have given, so a lost race reads as the refusal it is rather than a 500.
 *
 * 🔴 Both writers need it, not just the paid one. The free path inserts through
 * `createFreePlacement`, whose advisory locks are per placer and per target and
 * therefore do not re-check THIS rule inside the transaction.
 */
function asDuplicateRefusal(error: unknown): never {
  // Through the shared predicate rather than a hand-written `code === 'P2002'`,
  // because its docblock carries the caveat this site needs: P2002 only means
  // what we say it means where it is unambiguous. `Placement` now has this
  // partial unique index AND its primary key, so a pkey violation from a
  // desynced sequence would read as "already in this gallery". That needs a
  // restore-shaped accident and loses nothing when it happens - no row, no
  // escrow - so it is accepted, not defended against.
  if (isPrismaUniqueViolation(error))
    throw throwBadRequestError('remix gallery: that image is already in this gallery');
  throw error;
}

async function assertNotAlreadySubmitted({
  hostImageId,
  imageId,
}: {
  hostImageId: number;
  imageId: number;
}) {
  const existing = await dbWrite.placement.findFirst({
    where: {
      surface: SURFACE,
      targetType: TARGET_TYPE,
      targetId: hostImageId,
      status: { in: ['pending', 'approved'] },
      data: { path: ['imageId'], equals: imageId },
    },
    select: { id: true },
  });

  if (existing) throw throwBadRequestError('remix gallery: that image is already in this gallery');
}

type OwnerAction = 'approve' | 'decline' | 'remove';

export async function actOnRemixGallerySubmission({
  placementId,
  action,
  userId,
  isModerator = false,
  asModerator = false,
}: {
  placementId: number;
  action: OwnerAction;
  userId: number;
  isModerator?: boolean;
  asModerator?: boolean;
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
      resolvedAt: true,
      createdAt: true,
    },
  });

  if (!placement || placement.surface !== SURFACE)
    throw throwBadRequestError('remix gallery: that submission no longer exists');
  if (placement.ownerId !== userId && !isModerator)
    throw throwAuthorizationError('remix gallery: that submission is not on your content');

  if (action === 'remove' && placement.status !== 'approved')
    throw throwBadRequestError('remix gallery: only a live entry can be removed');
  if (action !== 'remove' && placement.status !== 'pending')
    throw throwBadRequestError('remix gallery: that submission has already been actioned');

  // The rating can move between submission and approval, and approval is the
  // moment it becomes public. Re-checked rather than trusted.
  if (action === 'approve') {
    // Refused rather than skipped. A row whose payload cannot be read is the
    // one case where waving the safety re-check through is least defensible.
    if (!isRemixGalleryPlacementData(placement.data))
      throw throwBadRequestError(
        'remix gallery: that submission is unreadable and cannot be approved'
      );

    await assertStillAcceptable({
      placementId: placement.id,
      imageId: placement.data.imageId,
    });
  }

  // A live entry cannot go through `settlePlacement`: that claims its
  // transition with `WHERE status = 'pending'`, so an approved row matches
  // nothing and the owner watches the entry stay exactly where it is. Taken
  // down by the same direct write the moderator path uses, and for the same
  // reason — see `removePlacementByModerator`.
  //
  // No money moves. Approval already paid the owner out of escrow, so there is
  // nothing left to refund; clawing it back after the fact would punish an
  // owner for taking down content they were entitled to remove.
  if (action === 'remove') {
    // Refused on the mutation, not merely by disabling the button. Approval
    // settles the money immediately, so without this an owner could accept a
    // submission, keep the Buzz and remove the entry before anyone saw it —
    // which is indistinguishable from an honest removal and costs the submitter
    // everything they paid.
    //
    // A moderator is exempt: a removal by a moderator is a moderation record
    // rather than an owner decision, and the abusive cases are the ones that
    // must not wait. On their own gallery they are exempt only when they asked
    // to be — otherwise a moderator would silently never be held to the wait
    // their own submitters were promised.
    //
    // `isModerator` is the permission and `asModerator` only picks between two
    // things this caller may already do, so the claim is read INSIDE the role
    // check rather than beside it. On someone else's gallery there is no
    // creator role to go back to, so the claim is not asked for.
    const isModeratorTakedown = isModerator && (placement.ownerId !== userId || asModerator);
    if (!isModeratorTakedown) {
      // Falls back to `createdAt` rather than skipping when `resolvedAt` is
      // absent. Gating the check on the column being set made this fail OPEN:
      // any approved row without one — a hand-seeded row, anything predating
      // the approval path writing it — could be removed immediately, which is
      // the exact case the lock exists to prevent. `createdAt` is never null,
      // so there is always a time to measure from.
      const removableAt = remixGalleryRemovableAt(placement.resolvedAt ?? placement.createdAt);
      if (removableAt > new Date())
        throw throwBadRequestError(
          `remix gallery: this entry can be removed from ${removableAt.toISOString()}. ${
            // The week itself is unchanged for a free entry — Justin's call, so
            // the two paths cannot differ on how long an approval binds. Only the
            // reason differs: nothing was paid, so the copy cannot say it was.
            // Note what this costs, because it is intended rather than an
            // oversight: an approved free entry holds one of the creator's free
            // slots for the whole week too.
            placement.free
              ? 'Accepting a remix is a week-long commitment either way, so it stays up for a week after you approve it.'
              : 'Someone paid to be featured here, so it stays up for a week after you approve it.'
          }`
        );
    }

    const { count } = await dbWrite.placement.updateMany({
      where: { id: placementId, status: 'approved' },
      data: {
        status: 'removed',
        // A moderator acting as one is a moderation record, not an owner
        // decision, and the two refund differently everywhere else in this
        // system. Recording it as `owner` would misattribute it — including on
        // their own gallery, where the moderator exemption above is what let
        // the removal through at all.
        removedBy: isModeratorTakedown ? 'moderator' : 'owner',
        // Not `resolvedAt`/`resolvedById`: those record who approved it, and
        // overwriting them here would destroy the approval trail.
        takenDownAt: new Date(),
        takenDownById: userId,
      },
    });

    if (!count)
      throw throwBadRequestError('remix gallery: that entry was already removed elsewhere');
    void onPlacementsTakenDown([placementId]);

    return { settled: true, removed: true };
  }

  // A decline charges the submitter the non-refundable share, and that share
  // prices the owner's attention: a spammer costs them a review. When the host
  // cannot show a gallery the owner was never offered a choice — approve is
  // refused above — so there is no judgement to charge for, and the submitter is
  // refunded in full — but recorded as a decline, because that is what happened.
  // Settling it as an expiry would have written the same money and then told
  // every later reader that the hold timed out with nobody acting.
  //
  // Without this, the fair outcome for the submitter was the one where the owner
  // ignored their queue: doing nothing expires the hold and returns everything,
  // while tidying up took 30% for a refusal caused entirely by the host's state.
  const declineRefundsInFull =
    action === 'decline' && !(await loadHostImage(placement.targetId)).showable;

  const result = await settlePlacement({
    placementId,
    action:
      action === 'approve' ? 'approve' : declineRefundsInFull ? 'declineUnshowableHost' : 'decline',
    actorId: userId,
  });

  // `settlePlacement` claims its transition with `WHERE status = 'pending'`, so
  // a race against the expiry sweep or a block moves no money and returns
  // `settled: false`. Reported rather than swallowed: a moderator action that
  // appeared to work and did not is what this cost us on chunk D.
  if (!result.settled)
    throw throwBadRequestError('remix gallery: that submission was already resolved elsewhere');

  // Approval is when the entry first renders. Membership did not change, but a fill that raced the
  // insert's bust may have cached "no entries" for this host (remix-gallery-hosts.cache).
  if (action === 'approve') await bustRemixGalleryHosts([placement.targetId]);

  // Fired only from behind that `settled` check, which is the whole double-pay
  // guard: it is true for exactly one call in a placement's life. Re-presenting a
  // placement this already paid for would spend a slot of the owner's daily cap
  // and move no Buzz, silently — see `remixAcceptReward`.
  //
  // Swallowed rather than rethrown, unlike the reward's own inline fail-soft: the
  // settle above already committed and paid out, so a throw here would report a
  // failure for an approval that happened and cannot be retried.
  //
  // Not for a team-waived row: the waiver covers the owner's price and nothing
  // else, and it holds no free slot, so paying for its accept would open a Buzz
  // path bounded only by the placer's daily waiver limit.
  if (
    action === 'approve' &&
    !(isRemixGalleryPlacementData(placement.data) && placement.data.waiver === TEAM_WAIVER)
  )
    await remixAcceptReward
      .apply({
        placementId: placement.id,
        ownerId: placement.ownerId,
        placerId: placement.placerId,
      })
      .catch((error) =>
        logToAxiom({
          name: 'remix-gallery',
          type: 'error',
          message: 'accept reward failed; the submission is approved and the owner unpaid',
          placementId: placement.id,
          error: error instanceof Error ? error.message : String(error),
        })
      );

  return result;
}

/**
 * Decline every pending submission rated above what this gallery accepts.
 *
 * The set is resolved here from (hostImageId, the owner's own rule) rather than
 * taken as a list of ids: an id list on a money path is forgeable, and a caller
 * who could name the rows could decline ones that are perfectly in band.
 *
 * Loops the single-placement path rather than growing a bulk settlement, for the
 * reason `actOnStickerPlacements` gives — a second route to a state that already
 * has rules is where this feature's defects have come from. Failures are counted,
 * not thrown: one row whose payout leg is having a bad day must not strand the
 * other nine, and `settlePlacement` claims with `WHERE status = 'pending'`, so a
 * partial run is safe to repeat.
 */
export async function declineOutOfBandRemixGallerySubmissions({
  hostImageId,
  userId,
}: {
  hostImageId: number;
  userId: number;
}) {
  const space = await resolvePlacementSpaceFor({
    surface: SURFACE,
    targetType: TARGET_TYPE,
    targetId: hostImageId,
  });
  // Not a permission check with a friendlier error — `actOnRemixGallerySubmission`
  // authorises every row it touches. This only avoids doing the work to build a
  // set that every settle would then refuse.
  if (space.ownerId !== userId)
    throw throwAuthorizationError('remix gallery: that gallery is not yours');

  const host = await loadHostImage(hostImageId);
  const band = remixGalleryMaxSubmissionLevel({
    rule: remixGalleryContentRule(space.settings),
    hostLevel: host.nsfwLevel,
    // Same fail-closed as the read path: an unresolvable host must not widen the
    // band, which here would mean declining fewer rows rather than more.
    hostMinor: host.minor,
  });

  const rows = await dbRead.placement.findMany({
    where: {
      surface: SURFACE,
      targetType: TARGET_TYPE,
      targetId: hostImageId,
      ownerId: userId,
      status: 'pending',
    },
    select: { id: true, data: true },
  });

  const entries = rows.filter((row) => isRemixGalleryPlacementData(row.data));
  const imageIds = entries.map((row) => (row.data as RemixGalleryPlacementData).imageId);
  if (!imageIds.length) return { considered: 0, settled: 0 };

  // Read straight from `Image` rather than through the queue's listability
  // filter: a submission whose image was since unpublished no longer appears in
  // the queue but is still pending, still holding escrow, and still out of band.
  // Leaving those behind would make the button quietly disagree with its label.
  const levels = await dbRead.image.findMany({
    where: { id: { in: imageIds } },
    select: { id: true, nsfwLevel: true },
  });
  const levelById = new Map(levels.map((image) => [image.id, image.nsfwLevel]));

  const outOfBand = entries.filter((row) => {
    const level = levelById.get((row.data as RemixGalleryPlacementData).imageId);
    // `band` is a ceiling compared with `<=`, not a bitmask — see
    // `remixGalleryLevelAllowed`, which is defined in terms of it.
    //
    // Strictly above, so an unrated row (level 0) is left alone rather than
    // swept up. `remixGalleryLevelAllowed` would call 0 inadmissible, which is
    // right for approval and wrong here: charging a decline fee for an image
    // that has no rating yet answers a question nobody asked. Its escrow is the
    // expiry sweep's to return in full.
    return !!level && level > band;
  });

  let settled = 0;
  for (const row of outOfBand) {
    try {
      await actOnRemixGallerySubmission({ placementId: row.id, action: 'decline', userId });
      settled++;
    } catch (error) {
      logToAxiom({
        name: 'remix-gallery',
        type: 'error',
        message: 'decline-out-of-band: one row failed to settle',
        placementId: row.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { considered: outOfBand.length, settled };
}

/**
 * Everything the submission had to satisfy to be sent, checked again at the
 * moment it becomes public.
 *
 * The rating is the reason this exists — a scanner can re-rate an image between
 * submission and approval, including down to 0 — so it is checked against the
 * host's ceiling under the owner's current rule, not just against the flags.
 * Checking the flags alone let an XXX entry onto a PG host under the very rule
 * that exists to prevent it.
 */
async function assertStillAcceptable({
  placementId,
  imageId,
}: {
  placementId: number;
  imageId: number;
}) {
  const placement = await dbWrite.placement.findUnique({
    where: { id: placementId },
    select: { targetId: true },
  });
  if (!placement) throw throwBadRequestError('remix gallery: that submission no longer exists');

  const submission = await loadSubmissionImage(imageId);
  if (
    submission.tosViolation ||
    submission.minor ||
    submission.poi ||
    submission.needsReview ||
    isRestrictedImage(submission)
  )
    throw throwBadRequestError('remix gallery: that image can no longer be shown');

  const space = await resolvePlacementSpaceFor({
    surface: SURFACE,
    targetType: TARGET_TYPE,
    targetId: placement.targetId,
  });

  const host = await loadHostImage(placement.targetId);
  // Refused rather than approved into a gallery that cannot render. The escrow
  // is released by expiry, which refunds in full, so waiting costs the submitter
  // nothing — approving costs them everything.
  if (!host.showable)
    throw throwBadRequestError('remix gallery: this image cannot show a gallery right now');

  if (
    !remixGalleryLevelAllowed({
      rule: remixGalleryContentRule(space.settings),
      submissionLevel: submission.nsfwLevel,
      hostLevel: host.nsfwLevel,
      hostMinor: host.minor,
    })
  )
    // Names both possibilities, because the rule is as likely to have moved as
    // the rating: an owner who tightens their content rule after submissions
    // arrive gets this on approval, and blaming the image would send them
    // looking at the wrong thing.
    throw throwBadRequestError(
      remixGalleryBlockedByMinorHost({
        submissionLevel: submission.nsfwLevel,
        hostMinor: host.minor,
      })
        ? MINOR_HOST_REFUSAL
        : "remix gallery: that image's rating no longer fits this gallery's content rule"
    );
}

/**
 * The submitter withdrawing before the owner has acted.
 *
 * Refunded in full and no decline fee: the fee is the price of the owner's
 * attention and a withdrawn submission never had any. Same money path as
 * expiry, which is why it reuses `expire` rather than growing a second one.
 */
export async function retractRemixGallerySubmission({
  placementId,
  placerId,
}: {
  placementId: number;
  placerId: number;
}) {
  const placement = await dbWrite.placement.findUnique({
    where: { id: placementId },
    select: { id: true, placerId: true, status: true, surface: true },
  });

  if (!placement || placement.surface !== SURFACE)
    throw throwBadRequestError('remix gallery: that submission no longer exists');
  if (placement.placerId !== placerId)
    throw throwAuthorizationError('remix gallery: that submission is not yours');
  if (placement.status !== 'pending')
    throw throwBadRequestError(
      'remix gallery: that submission has already been reviewed and cannot be withdrawn'
    );

  const result = await settlePlacement({ placementId, action: 'expire', actorId: placerId });
  if (!result.settled)
    throw throwBadRequestError('remix gallery: that submission was already resolved elsewhere');

  return result;
}

/**
 * Sets which entries are pinned, and their order among themselves.
 *
 * Written as a whole set rather than a per-entry toggle: the cap and the
 * ordering are properties of the set, and enforcing a cap one toggle at a time
 * means two concurrent pins can both see room for one more.
 */
export async function setRemixGalleryPins({
  hostImageId,
  ownerId,
  placementIds,
}: {
  hostImageId: number;
  ownerId: number;
  placementIds: number[];
}) {
  if (placementIds.length > REMIX_GALLERY_MAX_PINNED)
    throw throwBadRequestError(
      `remix gallery: you can pin up to ${REMIX_GALLERY_MAX_PINNED} entries`
    );
  if (new Set(placementIds).size !== placementIds.length)
    throw throwBadRequestError('remix gallery: an entry cannot be pinned twice');

  // Scoped to entries already pinned plus the ones being pinned now, rather
  // than every approved entry: a gallery can hold thousands, the cap is four,
  // and the modal commits on every drag. Reading the whole gallery to rewrite
  // four rows made a drag cost one UPDATE per entry.
  const entries = await dbWrite.placement.findMany({
    where: {
      surface: SURFACE,
      targetType: TARGET_TYPE,
      targetId: hostImageId,
      // The authorization guard. `hostImageId` is caller-supplied, so without
      // this any signed-in user could pin and unpin entries in anyone's gallery.
      ownerId,
      status: 'approved',
      OR: [{ id: { in: placementIds } }, { data: { path: ['pinnedAt'], not: Prisma.DbNull } }],
    },
    select: { id: true, data: true },
  });

  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const unknown = placementIds.filter((id) => !byId.has(id));
  if (unknown.length)
    throw throwBadRequestError('remix gallery: one of those entries is not in this gallery');

  const pinnedAt = new Date().toISOString();

  const writes = entries.flatMap((entry) => {
    const index = placementIds.indexOf(entry.id);
    const data = (
      isRemixGalleryPlacementData(entry.data) ? entry.data : {}
    ) as RemixGalleryPlacementData;

    const next = {
      ...data,
      pinnedAt: index === -1 ? null : data.pinnedAt ?? pinnedAt,
      position: index === -1 ? null : index,
    } satisfies RemixGalleryPlacementData;

    // A drag that reorders two pins should not rewrite the two it did not move.
    const unchanged =
      (data.pinnedAt ?? null) === next.pinnedAt && (data.position ?? null) === next.position;
    if (unchanged) return [];

    return [dbWrite.placement.update({ where: { id: entry.id }, data: { data: next } })];
  });

  if (writes.length) await dbWrite.$transaction(writes);

  return { pinned: placementIds.length };
}

/**
 * A gallery entry carries a whole feed-shaped image, not an id.
 *
 * The image-detail dialog browses a set it is handed and accepts only
 * `ImageGetInfinite[number]`, so "clicking an entry browses the gallery" cannot
 * be served by a thin projection — there is no lighter shape that works.
 *
 * `sortKey` is deliberately not on the entry. It exists to order and to page,
 * and it travels in the cursor; putting it on the item invites a client to sort
 * by it and quietly reimplement an ordering the server owns.
 */
export type RemixGalleryEntry = {
  placementId: number;
  placerId: number;
  pinned: boolean;
  /**
   * When the owner approved it. The removal lock is measured from here, and the
   * client needs it to say how long is left rather than guessing at the date.
   */
  resolvedAt: Date | null;
  image: AsyncReturnType<typeof getAllImages>['items'][number];
};

/**
 * The raw row, which is not the returned entry: Postgres has no boolean here
 * because the pinned flag is derived with a `CASE` so it can also be ordered by,
 * and `position` is only meaningful while sorting.
 */
type GalleryRow = {
  placementId: number;
  imageId: number;
  placerId: number;
  pinned: number;
  /** Coalesced in the query, so never null despite the column being nullable. */
  position: number;
  sortKey: number;
  resolvedAt: Date | null;
};

/**
 * Feed-shaped images for an already-decided page, keyed by id.
 *
 * Goes through `getAllImages` rather than projecting by hand: that function is
 * what defines `ImageGetInfinite`, and a second hand-rolled projection would
 * drift from it silently — the dialog would then receive something that type-
 * checks against a stale shape.
 *
 * **This does not decide which entries appear.** The ordering CTE has already
 * applied every visibility predicate and the keyset; this only fills in rows it
 * chose. `getAllImages` runs its own predicates too, and where the two disagree
 * the stricter answer wins by dropping the row — logged rather than swallowed,
 * because a persistent gap means the CTE is admitting something the feed would
 * not, which is a correctness bug in the CTE and not a display quirk.
 */
async function hydrateGalleryImages({
  imageIds,
  browsingLevel,
  user,
  asModerator,
  asOwner,
}: {
  imageIds: number[];
  browsingLevel: number;
  user?: SessionUser;
  asModerator: boolean;
  asOwner: boolean;
}) {
  if (!imageIds.length) return new Map<number, RemixGalleryEntry['image']>();

  const { items } = await getAllImages({
    ids: imageIds,
    // The page is already chosen, so this bounds the hydration rather than the
    // result — it must not be smaller than the page or rows go missing.
    limit: imageIds.length,
    browsingLevel,
    user,
    asModerator,
    asOwner,
    period: MetricTimeframe.AllTime,
    periodMode: 'published',
    sort: ImageSort.Newest,
    withMeta: false,
    include: ['cosmetics'],
  });

  const byId = new Map(items.map((image) => [image.id, image]));

  if (byId.size !== imageIds.length)
    logToAxiom({
      name: 'remix-gallery',
      type: 'warning',
      message: 'gallery page lost rows between the ordering query and hydration',
      requested: imageIds.length,
      hydrated: byId.size,
      missing: imageIds.filter((id) => !byId.has(id)),
    });

  return byId;
}

/**
 * One page of a gallery, pinned entries first and the rest in a seeded shuffle.
 *
 * The shuffle is the contest-collection scheme — a keyed hash permutation rather
 * than `random()` — because the detail view browses this set, and an order that
 * reshuffles between pages makes next/previous incoherent. The seed travels in
 * the cursor so a paging session stays on one permutation across an hour
 * boundary.
 *
 * The visibility predicates live **inside** the ordering CTE rather than outside
 * it. The collection implementation filters after ordering, which forces it to
 * sort the whole set on every page; filtering first lets the limit apply to rows
 * that will actually be returned.
 */
export async function getRemixGallery({
  hostImageId,
  browsingLevel,
  cursor,
  limit = REMIX_GALLERY_PAGE_SIZE,
  user,
  asModerator = false,
  asOwner = false,
}: {
  hostImageId: number;
  browsingLevel: number;
  cursor?: string | null;
  limit?: number;
  /** The viewer, so the hydration applies their blocks and hidden preferences. */
  user?: SessionUser;
  /** The request's views (`credentialViews`): without them the hydration reads as a plain viewer. */
  asModerator?: boolean;
  asOwner?: boolean;
}) {
  const parsed = parseGalleryCursor(cursor);
  const seed = parsed?.seed ?? remixGalleryShuffleSeed();
  const levels = onlySelectableLevels(browsingLevel);

  // Every column the ORDER BY sorts on has to appear here, in the same order and
  // the same direction, or the cursor cannot say where it stopped. `position`
  // was missing and pinned entries repeated across pages: the tie-break fell
  // through to `sortKey`, which does not agree with the order pinned rows are
  // actually shown in.
  const keyset = parsed
    ? Prisma.sql`AND (
        e.pinned < ${parsed.pinned}
        OR (e.pinned = ${parsed.pinned} AND e.position > ${parsed.position})
        OR (e.pinned = ${parsed.pinned} AND e.position = ${parsed.position} AND e."sortKey" < ${parsed.sortKey})
        OR (e.pinned = ${parsed.pinned} AND e.position = ${parsed.position} AND e."sortKey" = ${parsed.sortKey} AND e."placementId" < ${parsed.placementId})
      )`
    : Prisma.empty;

  const rows = await dbRead.$queryRaw<GalleryRow[]>`
    WITH e AS (
      SELECT
        pl.id AS "placementId",
        i.id AS "imageId",
        pl."placerId",
        pl."resolvedAt",
        CASE WHEN pl.data ->> 'pinnedAt' IS NOT NULL THEN 1 ELSE 0 END AS pinned,
        -- Coalesced rather than ordered NULLS LAST, because the keyset compares
        -- it and every comparison against NULL is NULL, which drops the row
        -- instead of paging past it.
        COALESCE((pl.data ->> 'position')::int, 2147483647) AS position,
        -- The ::text is load-bearing. Prisma binds this as a parameter, and
        -- concat() is variadic "any", so without a cast Postgres cannot infer
        -- the type and rejects the statement at parse time — every call throws.
        abs(mod(hashtext(concat(pl.id::text, ${seed.toString()}::text)), 1000000000)) AS "sortKey"
      FROM "Placement" pl
      JOIN "Image" i ON i.id = (pl.data ->> 'imageId')::int
      LEFT JOIN "Post" p ON p.id = i."postId"
      WHERE pl.surface = ${SURFACE}
        AND pl."targetType" = ${TARGET_TYPE}
        AND pl."targetId" = ${hostImageId}${entryIsVisible(levels, Prisma.sql`${hostImageId}`)}
    )
    SELECT * FROM e
    WHERE TRUE ${keyset}
    ORDER BY e.pinned DESC, e.position ASC, e."sortKey" DESC, e."placementId" DESC
    LIMIT ${limit + 1}
  `;

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];

  const images = await hydrateGalleryImages({
    imageIds: page.map((row) => row.imageId),
    browsingLevel,
    user,
    asModerator,
    asOwner,
  });

  return {
    items: page
      .map((row) => {
        const image = images.get(row.imageId);
        return image
          ? {
              placementId: row.placementId,
              placerId: row.placerId,
              pinned: row.pinned === 1,
              resolvedAt: row.resolvedAt,
              image,
            }
          : null;
      })
      .filter((entry): entry is RemixGalleryEntry => entry !== null),
    nextCursor:
      hasMore && last
        ? `${seed}:${last.pinned === 1 ? 1 : 0}:${last.position}:${last.sortKey}:${
            last.placementId
          }`
        : null,
  };
}

/**
 * What counts as a host depicting a minor. Three columns, because each catches a
 * population the others miss.
 *
 * `acceptableMinor` is the moderator checkbox "Realistic depiction of a minor",
 * and it is the load-bearing one. It is written by a function that touches no
 * other column, so it is independent of `minor` — and every other minor-related
 * gate in this codebase checks it, several without checking `minor` at all.
 *
 * `minor` alone is narrower than it looks: resolving a minor review without
 * `removeMinorFlag` writes `CASE WHEN "nsfwLevel" >= 4 THEN FALSE ELSE TRUE`, so
 * a set `minor` is nearly always a PG/PG-13 image already under this ceiling.
 * The R-and-above host the cap exists for lands in `acceptableMinor`.
 *
 * `needsReview = 'minor'` is the unresolved case, included because the
 * resolution can go either way and fail-closed is the posture everywhere else.
 *
 * Parameterised by alias rather than written twice. The second copy — one for
 * the `h` alias in the gallery read — was a hand-written duplicate, which is
 * exactly the shape that drifts silently and fails open.
 */
const hostIsMinor = (alias = 'i') => {
  const t = Prisma.raw(`"${alias}"`);
  return Prisma.sql`((${t}.minor OR ${t}."acceptableMinor" OR ${t}."needsReview" = 'minor') IS TRUE)`;
};

/**
 * Whether the host can display a gallery at all.
 *
 * Every check on this surface asked what the *submission* was, and none asked
 * whether the host could show it. A blocked or unscanned host is hidden from
 * everyone but its owner, yet nothing required the submitter to be able to see
 * it — so Buzz went into escrow for a placement that could never render, and
 * the submitter's only ways out were withdrawing or being charged the decline
 * fee. Not a safety hole, since display is gated either way; it is money taken
 * for something structurally unshowable.
 *
 * Built on `imageReviewedSql` rather than on `ingestion = 'Scanned'`, which is
 * what this originally said. That is *stricter* than the rule it claims to
 * track, and stricter in the direction that costs a creator revenue: a stalled
 * scan that a moderator rated, or a routine `Rescan` of a published image, is
 * visible to every viewer through that helper's second arm and would have been
 * refused here. Same mistake as reading `minor` alone — a hand-rolled predicate
 * where the repo already has the canonical one.
 *
 * The trailing `IS TRUE` matches its sibling. Every input here is NOT NULL
 * today, so it changes nothing — but that is a property of four column
 * defaults rather than of this expression, and a NULL leaking through a future
 * `NOT` would drop rows silently instead of keeping them.
 */
export const hostIsShowable = (alias = 'i') => {
  const t = Prisma.raw(`"${alias}"`);
  return Prisma.sql`((
    ${t}."needsReview" IS NULL
    AND ${imageReviewedSql(alias)}
    AND NOT ${hasBlockMarkerSql(alias)}
    AND NOT ${t}."tosViolation"
    AND ${t}."nsfwLevel" != ${NsfwLevel.Blocked}
    AND ${imageNotRestrictedSql({ alias })}
  ) IS TRUE)`;
};

/**
 * The host's rating and flags from the replica, for display decisions.
 *
 * Deliberately not `loadHostImage`: that reads the primary because it decides a
 * mutation, and this runs on every image-detail view. The predicates are shared,
 * so the two cannot disagree about *what* a minor or showable host is — only,
 * under replica lag, about a flag set in the last moment. The mutation still
 * refuses, so the cost of that window is a picker offering an image that is then
 * declined.
 */
async function readHostImage(hostImageId: number) {
  // Through Kysely, not Prisma's `$queryRaw` (see queryPrismaSql): an int4 and two booleans.
  // An id past int4 is no image: null, as Prisma answered, rather than a range error.
  if (!isPgInt4(hostImageId)) return null;
  const { kyselyRead } = await loadKyselyDb();
  const [row] = await queryPrismaSql<{ nsfwLevel: number; minor: boolean; showable: boolean }>(
    kyselyRead,
    Prisma.sql`
    SELECT i."nsfwLevel", ${hostIsMinor()} AS minor, ${hostIsShowable()} AS showable
    FROM "Image" i WHERE i.id = ${hostImageId}
  `
  );
  return row ?? null;
}

/**
 * The display-side half of the minor-host ceiling.
 *
 * The mutation refuses an over-rating submission, but a host can be flagged as
 * depicting a minor *after* entries were approved, and approval is irreversible
 * for a week. So the ceiling is applied on read too — an entry that becomes
 * inadmissible stops rendering rather than waiting on a takedown.
 */
const minorHostCeiling = (host: Prisma.Sql) => Prisma.sql`
        AND (
          i."nsfwLevel" <= ${REMIX_GALLERY_MINOR_HOST_MAX_LEVEL}
          OR NOT EXISTS (
            SELECT 1 FROM "Image" h WHERE h.id = ${host} AND ${hostIsMinor('h')}
          )
        )`;

/**
 * The display-side half of the creator's content rule.
 *
 * 🔴 This used to be enforced by accident and the accident was removed. The
 * detail page wrapped its sidebar in a provider set to the HOST image's rating,
 * so an entry above the host could not intersect the level and did not render.
 * That scoping was wrong for other reasons — it hid entries from the very viewer
 * who was allowed to see them, 161 of 488 approved on 2026-08-29 — and removing
 * it left the band enforced at submit, at approve and on the decline sweep, but
 * nowhere on read.
 *
 * Which matters because a host's rating can move AFTER entries are approved, and
 * approval is irreversible for a week (`REMIX_GALLERY_REMOVAL_LOCK_HOURS`). A
 * moderator re-rating a host down would otherwise leave R entries rendering on
 * what is now a PG page, past the band its owner set. Same argument as
 * `minorHostCeiling` above; that one got its display half and this one did not.
 *
 * The rule is resolved across all three placement scopes, image then post then
 * user, because `resolvePlacementSpace` merges `settings` PER KEY — an image
 * with no row of its own still inherits its owner's rule. Querying only the
 * image scope reports "no row, so the default" and is wrong: measured on prod
 * 2026-08-30, 280 of 548 approved entries resolve to `any` through a user-scope
 * row, and 80 of those sit above their host. Under `any` they are exactly what
 * the creator opted into, so they must keep rendering.
 *
 * Deliberately NOT applying the minor cap: `minorHostCeiling` already does, and
 * it applies under both rules. Repeating it here would be a second copy of a
 * ceiling that is allowed to change.
 */
const hostContentBand = (host: Prisma.Sql) => Prisma.sql`
        AND (
          COALESCE(
            (SELECT s.settings ->> 'contentRule' FROM "PlacementSpace" s
              WHERE s.surface = ${SURFACE} AND s."entityType" = 'image'
                AND s."entityId" = ${host}),
            (SELECT s.settings ->> 'contentRule' FROM "PlacementSpace" s
              JOIN "Image" hp ON hp.id = ${host}
              WHERE s.surface = ${SURFACE} AND s."entityType" = 'post'
                AND s."entityId" = hp."postId"),
            (SELECT s.settings ->> 'contentRule' FROM "PlacementSpace" s
              JOIN "Image" hu ON hu.id = ${host}
              WHERE s.surface = ${SURFACE} AND s."entityType" = 'user'
                AND s."entityId" = hu."userId"),
            ${REMIX_GALLERY_DEFAULT_CONTENT_RULE}
          ) = 'any'
          OR i."nsfwLevel" <= (SELECT h."nsfwLevel" FROM "Image" h WHERE h.id = ${host})
        )`;

/**
 * True unless the host's gallery resolves to off: image setting, then post, then account, then
 * the surface default, as `resolvePlacementSpace` does. Off is the creator's remix opt-out, so
 * storylines started from the host are not listed on it.
 */
const hostGalleryOpen = (host: Prisma.Sql) => Prisma.sql`
        COALESCE(
          (SELECT s.mode FROM "PlacementSpace" s
            WHERE s.surface = ${SURFACE} AND s."entityType" = 'image'
              AND s."entityId" = ${host}),
          (SELECT s.mode FROM "PlacementSpace" s
            JOIN "Image" hp ON hp.id = ${host}
            WHERE s.surface = ${SURFACE} AND s."entityType" = 'post'
              AND s."entityId" = hp."postId"),
          (SELECT s.mode FROM "PlacementSpace" s
            JOIN "Image" hu ON hu.id = ${host}
            WHERE s.surface = ${SURFACE} AND s."entityType" = 'user'
              AND s."entityId" = hu."userId"),
          ${PLACEMENT_SURFACES[SURFACE].defaultMode}
        ) <> 'off'`;

/**
 * Which approved entries a viewer may see, as one fragment.
 *
 * 🔴 There is no second copy of this. It was written out by hand in the ordering
 * read and again in the existence check, with a comment on the second saying the
 * two had to stay identical — which is a rule enforced by nobody. A batched
 * count would have been the third, and a count that filters differently from the
 * gallery it opens says four and shows two, or puts a thumbnail on a feed card
 * past the viewer's browsing level.
 *
 * `host` is a SQL reference rather than an id so the minor-host ceiling can be
 * correlated per row: `${hostImageId}` for one gallery, `pl."targetId"` when the
 * query spans a surface's worth of them.
 *
 * Assumes the aliases the callers use: `pl` the placement, `i` the entry image,
 * `p` the entry's post.
 */
const entryIsVisible = (levels: number, host: Prisma.Sql) => Prisma.sql`
        AND pl.status = 'approved'${postedImageIsVisible(levels, host)}`;

/** `entryIsVisible` without the placement: also the gate on a spark storyline's preview images. */
const postedImageIsVisible = (levels: number, host: Prisma.Sql) => Prisma.sql`
        AND p."publishedAt" IS NOT NULL
        AND p."publishedAt" < now()
        -- 🔴 Published is not the same as public. A post inherits its
        -- availability from the model version, so it can be published AND
        -- private, and nothing on the submission path reads the column — such an
        -- image submits and approves normally. The ordering read never needed
        -- this because hydration went through getAllImages, which carries its
        -- own private guard and quietly dropped the row; the batched read does
        -- not hydrate, so without this it hands back the URL of an image its
        -- owner marked not-public.
        --
        -- No owner arm, deliberately: getAllImages re-admits a private image
        -- to its own author, which is right for their own feed and wrong on
        -- somebody else's public gallery.
        --
        -- 🔴 The ::"Availability" cast is load-bearing, not decoration. (No
        -- backticks in this comment: a template literal ends at the first one.)
        -- Prisma binds an interpolated string as text, and Postgres has no
        -- "Availability" <> text operator, so without the cast the WHOLE query
        -- dies at parse time with SQLSTATE 42883 — every caller of this
        -- fragment 500s deterministically, not just the rows a private post
        -- would have filtered. Same shape as meilisearch/cleanup.ts and
        -- models.search-index.ts.
        AND p."availability" != ${Availability.Private}::"Availability"
        AND i.ingestion = 'Scanned'
        AND i."needsReview" IS NULL
        AND NOT i."tosViolation"
        AND NOT i.minor
        AND NOT i."acceptableMinor"
        AND NOT i.poi
        AND (i."nsfwLevel" & ${levels}) != 0
        AND i."nsfwLevel" != 0
        AND ${imageNotRestrictedSql()}${minorHostCeiling(host)}${hostContentBand(host)}`;

export function parseGalleryCursor(cursor?: string | null) {
  if (!cursor) return null;
  const parts = cursor.split(':');
  if (parts.length !== 5) return null;

  const [seed, pinned, position, sortKey, placementId] = parts.map(Number);
  // A malformed cursor becomes a fresh first page rather than a NaN
  // interpolated into the query, which would silently select a different but
  // stable permutation.
  if (![seed, pinned, position, sortKey, placementId].every(Number.isFinite)) return null;

  return { seed, pinned, position, sortKey, placementId };
}

/**
 * Whether a gallery should render at all.
 *
 * `off` means the owner is not accepting new submissions, not that what they
 * already accepted disappears — otherwise a creator could take the Buzz and
 * then hide everything they sold. So an off gallery with live entries still
 * renders, and only an off *and* empty one goes away.
 */
/**
 * Whether this gallery has anything the viewer may see.
 *
 * Its own query rather than `getRemixGallery({ limit: 1 })`: that path now
 * hydrates a whole feed-shaped image, and this runs on every image detail view
 * including the overwhelming majority that have no gallery at all.
 *
 * The predicates are the ordering query's, minus the ordering — they must stay
 * identical or an owner is shown a card for entries nobody else can see. The
 * shuffle plays no part in whether something exists.
 */
async function galleryHasEntries({
  hostImageId,
  browsingLevel,
}: {
  hostImageId: number;
  browsingLevel: number;
}) {
  const levels = onlySelectableLevels(browsingLevel);

  // A host with no placement at all has nothing to show, and that is most hosts: answered from
  // the negative cache without the query (remix-gallery-hosts.cache).
  if (!(await getRemixGalleryHostsWithEntries([hostImageId])).has(hostImageId)) return false;

  // Through Kysely, not Prisma's `$queryRaw` (see queryPrismaSql): one boolean.
  const { kyselyRead } = await loadKyselyDb();
  const [row] = await queryPrismaSql<{ exists: boolean }>(
    kyselyRead,
    Prisma.sql`
    SELECT EXISTS (
      SELECT 1
      FROM "Placement" pl
      JOIN "Image" i ON i.id = (pl.data ->> 'imageId')::int
      LEFT JOIN "Post" p ON p.id = i."postId"
      WHERE pl.surface = ${SURFACE}
        AND pl."targetType" = ${TARGET_TYPE}
        AND pl."targetId" = ${hostImageId}${entryIsVisible(levels, Prisma.sql`${hostImageId}`)}
    ) AS "exists"
  `
  );

  return row?.exists ?? false;
}

/** Thumbnails a card shows before the `+N` tile takes over. */
export const REMIX_GALLERY_CARD_THUMBS = 4;

export type RemixGalleryCardEntry = {
  imageId: number;
  url: string;
  type: MediaType;
  username: string | null;
  nsfwLevel: number;
};

export type SparkStorylineCardEntry = {
  storylineId: number;
  title: string;
  username: string | null;
  /** First images of its chapters this viewer may see on this host, chapter 1 first. */
  previews: { url: string; type: MediaType; nsfwLevel: number }[];
};

export type RemixGalleryCardSummary = {
  count: number;
  entries: RemixGalleryCardEntry[];
  /** Storylines started from the host. Absent where they were not asked for. */
  storylines?: { count: number; entries: SparkStorylineCardEntry[] };
};

/** Chapter images a spark storyline's tile pages through. */
export const SPARK_STORYLINE_PREVIEWS = 5;

/**
 * Counts and preview thumbnails for a surface's worth of host images.
 *
 * Batched rather than carried in the feed payload. Joining this into
 * `getInfiniteImages` would put it on the hottest path in the product — one that
 * is edge-cached for anonymous viewers, and implemented twice over Meili and the
 * database, so the join would be too. It also cannot be stored: the count is
 * scoped to the viewer's browsing level, so a number computed once is wrong for
 * somebody.
 *
 * The thumbnails ride along in the same statement rather than waiting for the
 * hover. Cheap because so few hosts have entries at all, and it means opening the
 * strip fires no request and needs no skeleton.
 *
 * One statement, not two: `count(*) OVER` gives the true total from the same scan
 * that `row_number()` takes the top few from, so the `+N` is the real remainder
 * rather than the number of rows that happened to come back.
 *
 * 🔴 Per-viewer blocks are NOT applied here, and the gallery itself does apply
 * them when it hydrates. So a blocked creator's remix is counted, and can appear
 * as a thumbnail, on a card belonging to someone who blocked them.
 */
export async function getRemixGalleryCardSummaries({
  imageIds,
  browsingLevel,
  storylinesFor,
}: {
  imageIds: number[];
  browsingLevel: number;
  /** Set to list the storylines started from each host, for this viewer. */
  storylinesFor?: { viewer: Viewer };
}): Promise<Record<number, RemixGalleryCardSummary>> {
  if (!imageIds.length) return {};
  const [summaries, storylines] = await Promise.all([
    getRemixEntrySummaries({ imageIds, browsingLevel }),
    storylinesFor
      ? getSparkStorylineSummaries({ imageIds, browsingLevel, viewer: storylinesFor.viewer })
      : undefined,
  ]);
  for (const [hostId, summary] of Object.entries(storylines ?? {}))
    (summaries[Number(hostId)] ??= { count: 0, entries: [] }).storylines = summary;
  return summaries;
}

/**
 * Storylines started from each host, for its card: listed only while the host's
 * gallery is open, the storyline is one this viewer would find in the feed, and
 * neither side of the spark blocks the other. One statement, previews included.
 */
async function getSparkStorylineSummaries({
  imageIds,
  browsingLevel,
  viewer,
}: {
  imageIds: number[];
  browsingLevel: number;
  viewer: Viewer;
}) {
  const levels = onlySelectableLevels(browsingLevel);
  // Caller ids, bound as `int[]`: one past int4 would fail the whole statement (see isPgInt4).
  const ids = [...new Set(imageIds)].filter(isPgInt4);
  if (!ids.length) return {};
  const excluded = [...(await getViewerExcludedIds(viewer))];
  // Through Kysely, not Prisma's `$queryRaw` (see queryPrismaSql). `total` is `count(*) OVER`, an
  // int8: Prisma returned it as a bigint, the Kysely pools as a number, and `Number()` below takes
  // either. `previews` is jsonb, parsed alike.
  const { kyselyRead } = await loadKyselyDb();
  const rows = await queryPrismaSql<
    Omit<SparkStorylineCardEntry, 'previews'> & {
      hostId: number;
      total: number | bigint;
      previews: SparkStorylineCardEntry['previews'];
    }
  >(
    kyselyRead,
    Prisma.sql`
    WITH listed AS (
      SELECT st.id AS "storylineId", st.title, st."sparkImageId" AS "hostId", u.username,
        row_number() OVER (PARTITION BY st."sparkImageId" ORDER BY st.id DESC) AS rn,
        count(*) OVER (PARTITION BY st."sparkImageId") AS total
      FROM "Storyline" st
      JOIN "Image" h ON h.id = st."sparkImageId"
      JOIN "User" u ON u.id = st."userId"
      JOIN "StorylineChapter" rc ON rc."storylineId" = st.id AND rc.depth = 0
      LEFT JOIN "Post" rp ON rp.id = rc."postId"
      LEFT JOIN "User" ru ON ru.id = rp."userId"
      WHERE st."sparkImageId" = ANY(${ids}::int[])
        AND st."tosViolation" = false
        AND u."bannedAt" IS NULL AND u."deletedAt" IS NULL
        AND ${storylineRootVisibleSql}
        AND (${storyLevelSql} & ${levels}::int) <> 0
        AND st."userId" <> ALL(${excluded}::int[])
        AND NOT EXISTS (
          SELECT 1 FROM "UserEngagement" blk
          WHERE blk.type = 'Block'
            AND ((blk."userId" = h."userId" AND blk."targetUserId" = st."userId")
              OR (blk."userId" = st."userId" AND blk."targetUserId" = h."userId"))
        )
        AND ${hostGalleryOpen(Prisma.raw('st."sparkImageId"'))}
    )
    SELECT l."storylineId", l.title, l."hostId", l.username, l.total, pv.previews
    FROM listed l
    JOIN "Storyline" st ON st.id = l."storylineId"
    CROSS JOIN LATERAL (
      SELECT COALESCE(jsonb_agg(
        jsonb_build_object('url', f.url, 'type', f.type, 'nsfwLevel', f."nsfwLevel")
        ORDER BY f.depth, f."chapterId"), '[]'::jsonb) AS previews
      FROM (
        SELECT * FROM (
          SELECT DISTINCT ON (c.id) c.id AS "chapterId", c.depth, i.url, i.type, i."nsfwLevel"
          FROM "StorylineChapter" c
          JOIN "Post" p ON p.id = c."postId"
          JOIN "User" cu ON cu.id = p."userId"
          JOIN "Image" i ON i."postId" = p.id
          WHERE c."storylineId" = st.id
            AND c."removedAt" IS NULL
            AND p."tosViolation" = false
            AND cu."bannedAt" IS NULL AND cu."deletedAt" IS NULL
            AND p."userId" <> ALL(${excluded}::int[])
            AND (p."nsfwLevel" & ~(${storylineCeilingSql} * 2 - 1)) = 0
            AND (i."nsfwLevel" & ~(${storylineCeilingSql} * 2 - 1)) = 0${postedImageIsVisible(
      levels,
      Prisma.raw('l."hostId"')
    )}
          ORDER BY c.id, i.index NULLS LAST, i.id
        ) firsts
        ORDER BY depth, "chapterId"
        LIMIT ${SPARK_STORYLINE_PREVIEWS}
      ) f
    ) pv
    WHERE l.rn <= ${REMIX_GALLERY_CARD_THUMBS}
    ORDER BY l."hostId", l.rn
  `
  );

  const summaries: Record<number, NonNullable<RemixGalleryCardSummary['storylines']>> = {};
  for (const row of rows) {
    const summary = (summaries[row.hostId] ??= { count: Number(row.total), entries: [] });
    summary.entries.push({
      storylineId: row.storylineId,
      title: row.title,
      username: row.username,
      previews: row.previews,
    });
  }
  return summaries;
}

async function getRemixEntrySummaries({
  imageIds,
  browsingLevel,
}: {
  imageIds: number[];
  browsingLevel: number;
}): Promise<Record<number, RemixGalleryCardSummary>> {
  const levels = onlySelectableLevels(browsingLevel);
  // Only hosts with any placement can have an entry to count, and almost none do: the rest are
  // answered from the negative cache (remix-gallery-hosts.cache), and with none left there is no
  // query at all.
  const withEntries = await getRemixGalleryHostsWithEntries(imageIds);
  const ids = [...new Set(imageIds)].filter((id) => withEntries.has(id));
  if (!ids.length) return {};

  // Through Kysely, not Prisma's `$queryRaw` (see queryPrismaSql). `total` is `count(*) OVER`, an
  // int8: Prisma returned it as a bigint, the Kysely pools as a number; `Number()` takes either.
  const { kyselyRead } = await loadKyselyDb();
  const rows = await queryPrismaSql<{
    hostId: number;
    imageId: number;
    url: string;
    type: MediaType;
    nsfwLevel: number;
    username: string | null;
    total: number | bigint;
  }>(
    kyselyRead,
    Prisma.sql`
    WITH visible AS (
      SELECT
        pl."targetId" AS "hostId",
        i.id AS "imageId",
        i.url,
        i.type,
        i."nsfwLevel",
        u.username,
        row_number() OVER (
          PARTITION BY pl."targetId"
          ORDER BY
            (pl.data ->> 'pinnedAt' IS NOT NULL) DESC,
            COALESCE((pl.data ->> 'position')::int, 2147483647) ASC,
            pl.id DESC
        ) AS rn,
        count(*) OVER (PARTITION BY pl."targetId") AS total
      FROM "Placement" pl
      JOIN "Image" i ON i.id = (pl.data ->> 'imageId')::int
      LEFT JOIN "Post" p ON p.id = i."postId"
      LEFT JOIN "User" u ON u.id = i."userId"
      WHERE pl.surface = ${SURFACE}
        AND pl."targetType" = ${TARGET_TYPE}
        AND pl."targetId" IN (${Prisma.join(ids)})${entryIsVisible(
      levels,
      Prisma.raw('pl."targetId"')
    )}
    )
    SELECT "hostId", "imageId", url, type, "nsfwLevel", username, total
    FROM visible
    WHERE rn <= ${REMIX_GALLERY_CARD_THUMBS}
    ORDER BY "hostId", rn
  `
  );

  const summaries: Record<number, RemixGalleryCardSummary> = {};
  for (const row of rows) {
    // `count(*) OVER` is an int8: a bigint, which does not survive JSON, from Prisma; a number
    // from the Kysely pools.
    const summary = (summaries[row.hostId] ??= { count: Number(row.total), entries: [] });
    summary.entries.push({
      imageId: row.imageId,
      url: row.url,
      type: row.type,
      username: row.username,
      nsfwLevel: row.nsfwLevel,
    });
  }
  return summaries;
}

/**
 * What the viewer has waiting on this gallery, so submitting is not a button
 * that appears to do nothing.
 *
 * Scoped to the viewer's own rows: how many submissions an owner is sitting on
 * is the owner's business, and `pendingCount` above is the owner-only number.
 * Rows whose image no longer resolves are kept — an unpublished or re-flagged
 * image is exactly when the submitter needs to see the row and withdraw it.
 */
async function getViewerPendingSubmissions({
  hostImageId,
  viewerId,
  domainLevels,
  viewerLevels,
}: {
  hostImageId: number;
  viewerId: number;
  /** Levels this domain may serve. Rows above it come back without their asset. */
  domainLevels: number;
  /** The viewer own band. Marked on each row, never filtered on. */
  viewerLevels: number;
}) {
  const pendingInput = {
    surface: SURFACE,
    targetType: TARGET_TYPE,
    targetId: hostImageId,
    placerId: viewerId,
    limit: REMIX_GALLERY_MAX_PENDING_PER_OWNER,
  };
  const rows = await readViewerPendingPlacementsViaKysely(
    (
      await loadKyselyDb()
    ).kyselyRead,
    pendingInput
  );

  const entries = rows.filter((row) => isRemixGalleryPlacementData(row.data));
  const imageIds = entries.map((row) => (row.data as RemixGalleryPlacementData).imageId);
  if (!imageIds.length) return [];

  const images = await dbRead.$queryRaw<GalleryThumbImage[]>`
    SELECT i.id, i.url, i.width, i.height, i.type, i.metadata, i."nsfwLevel"
    FROM "Image" i
    WHERE i.id IN (${Prisma.join(imageIds)})
  `;
  const byId = new Map(images.map((image) => [image.id, image]));

  return entries.map((row) => ({
    placementId: row.id,
    amount: row.amount,
    free: row.free,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    image: toQueueImage(
      byId.get((row.data as RemixGalleryPlacementData).imageId),
      domainLevels,
      viewerLevels
    ),
  }));
}

type GalleryThumbImage = {
  id: number;
  url: string;
  width: number | null;
  height: number | null;
  type: MediaType;
  metadata: MixedObject | null;
  nsfwLevel: number;
};

/**
 * Re-exported rather than redeclared. Both queues answer one question — may this
 * domain be sent this asset — and two copies of that answer is the drift the
 * shared listability fragment exists to prevent.
 */
export type QueueImage = SharedQueueImage<GalleryThumbImage>;

/**
 * Whether an image can be shown in a review queue, as one definition rather than
 * two copies of a WHERE clause. The badge and the list that badge counts must
 * agree, and they disagreed for as long as each carried its own.
 */
const queueImageIsListable = (imageId: Prisma.Sql) => Prisma.sql`
  EXISTS (
    SELECT 1
    FROM "Image" i
    JOIN "Post" p ON p.id = i."postId"
    WHERE i.id = ${imageId}
      AND p."publishedAt" IS NOT NULL
      AND i.ingestion = 'Scanned'
      AND NOT i."tosViolation"
      AND NOT i.minor
      AND NOT i.poi
  )`;

/**
 * Not in `queueImageIsListable`: the readiness pass refunds a restricted submission still awaiting
 * readiness. One flagged after its clock started is hidden from the owner here and left to expire.
 */
const submissionShownToOwner = (ownerId: number) => Prisma.sql`
  EXISTS (
    SELECT 1
    FROM "Image" si
    WHERE si.id = (pl.data ->> 'imageId')::int
      AND ${imageNotRestrictedSql({ alias: 'si', viewerId: ownerId })}
  )`;

/**
 * Both images are tested: a submission the owner can see, on a host that still
 * renders. A host taken down after submissions arrived leaves rows nobody can
 * judge — the gallery they would appear in is gone — and those refund in full on
 * expiry rather than costing the submitter a decline fee.
 */
async function countListablePendingSubmissions({
  hostImageId,
  ownerId,
}: {
  hostImageId: number;
  ownerId: number;
}) {
  const [row] = await dbRead.$queryRaw<{ count: number }[]>`
    SELECT count(*)::int AS count
    FROM "Placement" pl
    WHERE pl.surface = ${SURFACE}
      AND pl."targetType" = ${TARGET_TYPE}
      AND pl."targetId" = ${hostImageId}
      AND pl."ownerId" = ${ownerId}
      AND pl.status = 'pending'
      AND ${queueImageIsListable(Prisma.sql`(pl.data ->> 'imageId')::int`)}
      AND ${queueImageIsListable(Prisma.sql`pl."targetId"`)}
      AND ${submissionShownToOwner(ownerId)}
  `;

  return row?.count ?? 0;
}

export async function getRemixGalleryVisibility({
  hostImageId,
  browsingLevel,
  viewerId,
  domainLevels,
}: {
  hostImageId: number;
  browsingLevel: number;
  /** Decides whether the pending count is computed at all. */
  viewerId?: number;
  /** Levels this domain may serve. Rows above it come back without their asset. */
  domainLevels: number;
}) {
  const [space, hasEntries, host] = await Promise.all([
    resolvePlacementSpaceFor({ surface: SURFACE, targetType: TARGET_TYPE, targetId: hostImageId }),
    galleryHasEntries({ hostImageId, browsingLevel }),
    readHostImage(hostImageId),
  ]);

  // Counted here rather than by a second round trip from the card, and only for
  // the owner — it is the one number that makes the panel actionable, and
  // nobody else may know how many submissions someone is sitting on. The card
  // already awaits this query, so for every other viewer this costs nothing.
  //
  // Counts what the queue can actually render, not every pending row. A bare
  // count counts submissions whose image is deleted, unpublished, mid-ingestion
  // or filtered, and the queue drops exactly those — so the badge said 2 over a
  // list that showed none, and the owner went looking for work that was not
  // there. The escrow behind a row that cannot be listed is released by the
  // expiry sweep rather than by a decision nobody could make.
  const pendingCount =
    viewerId && viewerId === space.ownerId
      ? await countListablePendingSubmissions({ hostImageId, ownerId: space.ownerId })
      : 0;

  // The submitter's own pending rows. Without this, submitting shows nothing at
  // all on the image it was sent to — the money left and the page looked
  // unchanged. Skipped for the owner, whose pending view is the queue above.
  const viewerPending =
    viewerId && viewerId !== space.ownerId
      ? await getViewerPendingSubmissions({
          hostImageId,
          viewerId,
          domainLevels,
          viewerLevels: browsingLevel,
        })
      : [];

  // The ceiling the picker filters on, so a submitter is not offered an image the
  // mutation will refuse — and, for a minor-flagged host, is not shown a grid of
  // their own mature work next to a Submit button.
  //
  // Withheld from anyone who cannot act on it. Under the `any` rule this number
  // is 2 only when the host carries a minor flag, so returning it unconditionally
  // from a public query turned every image id into a one-call oracle for another
  // user's moderation state — including an *unresolved* review on an image the
  // caller cannot even view. The refusal message on the mutation is anonymised
  // for exactly that reason; this would have shipped the same fact as a number.
  // Signed in, gallery open, not your own: the case the picker needs and nothing
  // wider.
  const canSubmitHere =
    !!viewerId && space.mode !== 'off' && viewerId !== space.ownerId && !!host?.showable;
  const maxSubmissionLevel = canSubmitHere
    ? remixGalleryMaxSubmissionLevel({
        rule: remixGalleryContentRule(space.settings),
        hostLevel: host?.nsfwLevel ?? 0,
        // A host row that no longer resolves fails closed rather than lifting the
        // ceiling.
        hostMinor: host?.minor ?? true,
      })
    : null;

  // The same ceiling, for the owner instead of the submitter. `maxSubmissionLevel`
  // is withheld from them by the rule above, which is right for every other
  // caller and leaves the review UI unable to say what its own gallery accepts.
  // Named apart so that rule keeps its contract: this is the owner's setting
  // applied to the owner's image, and tells them nothing they did not set.
  const acceptedMaxLevel =
    viewerId && viewerId === space.ownerId
      ? remixGalleryMaxSubmissionLevel({
          rule: remixGalleryContentRule(space.settings),
          hostLevel: host?.nsfwLevel ?? 0,
          hostMinor: host?.minor ?? true,
        })
      : null;

  // The actual Buzz a decline would cost, not a percentage the reader has to
  // apply themselves — a hardcoded 30% would be a promise this layer cannot
  // keep. `space.declineFee` is `declineFeeAmount` (the helper the refund uses)
  // over this space's price, at the rate the space was resolved with. The hold
  // does not reuse that rate: submit calls `holdPlacementEscrow` with none, and
  // the escrow reads the config again at that moment, so an operator rate
  // change between quote and submit makes the two differ.
  const declineFee = space.price == null ? null : space.declineFee;

  return {
    open: space.mode !== 'off',
    hasEntries,
    render: space.mode !== 'off' || hasEntries,
    price: space.price,
    ownerId: space.ownerId,
    // The owner's name and cut, so the submit button can say where the money goes
    // without the copy asserting it.
    ownerUsername: space.ownerUsername,
    ownerShare: space.ownerShare,
    // What the creator accepts is theirs to publish — it is a setting on their
    // own image, the same standing as `price`.
    freeSlots: space.freeSlots,
    // How many are currently *held* is not. It is a count of pending and
    // approved submissions on someone's image, which is the fact `pendingCount`
    // above is owner-only to protect — a public number here would let anyone
    // watch a creator's queue fill by polling an id.
    //
    // Withheld under the same rule as `maxSubmissionLevel`: signed in, gallery
    // open, not your own. That is exactly the case the submit card needs, and
    // nothing wider. `freeSlots` alone still tells a signed-out viewer whether
    // the creator takes free submissions at all.
    //
    // Both are needed together because `freeSlotsRemaining: 0` means two things
    // — the resolver short-circuits the reservation count at zero capacity — and
    // the two need different copy: one is a setting, the other is a queue.
    freeSlotsRemaining: canSubmitHere ? space.freeSlotsRemaining : null,
    declineFee,
    pendingCount,
    viewerPending,
    maxSubmissionLevel,
    acceptedMaxLevel,
  };
}

/**
 * Where the viewer stands on submitting to this gallery for free.
 *
 * **Every number here is a listing.** The allowance, the slot count and the
 * verification are all stale the moment they return, and the refusals live in
 * `createRemixGallerySubmission` and `createFreePlacement`. This exists so the
 * submit card can offer the free option and say what it costs, not so anything
 * can be decided on it — a control that defaults to free has to survive losing
 * the race for the last slot.
 *
 * Scoped to `imageIds` the picker has already loaded rather than sweeping the
 * viewer's library: a submitter with tens of thousands of images would otherwise
 * pay for a containment scan over all of them to render one badge.
 *
 * And scoped to the viewer's **own** images, which is not only about relevance:
 * answering "was this image generated from that one" for arbitrary ids would
 * turn the endpoint into an oracle for other people's generation inputs.
 */
/**
 * How many sources one image may offer.
 *
 * Mirrors `MAX_SOURCE_IMAGES` in `remix-provenance.ts` rather than importing it:
 * that one bounds what a token may CLAIM at mint time, this one bounds what a
 * read will ACT on, and they are allowed to diverge. Measured 2026-08-27: every
 * remix in a 24h prod sample had exactly one source, so this is a ceiling on a
 * pathological row, not a limit anyone reaches.
 */
const REMIX_SOURCE_LIMIT = 8;

/**
 * The galleries one of your own images could be submitted to, resolved from its
 * own provenance.
 *
 * The inverse of every other read on this surface, which starts from a host and
 * asks about candidate submissions. The post editor knows only the image it just
 * uploaded, so it needs to go the other way.
 *
 * Sources come from `sanitizeProvenance`'s ids and never from anything the
 * caller sends. That is the same rule the free gate relies on — a submitter who
 * could name their own hosts could name a host they never remixed, and be
 * offered a free submission into it.
 *
 * Measured 2026-08-27: every remix in a 24h prod sample had exactly one source
 * (101 of 101), so this returns a list because `sourceImageIds` is one, not
 * because two is a case anyone has seen.
 */
export async function getRemixSourcesForImage({
  imageId,
  placerId,
  domainLevels,
  viewerLevels,
  viewer,
}: {
  imageId: number;
  placerId: number;
  /** The request: a source host it could not open on its page (`assertImageMediaVisible`) is left out. */
  viewer: MediaViewer;
  /**
   * Levels this domain may serve. A host above it is left out, or for its owner and moderators
   * comes back without its asset.
   */
  domainLevels: number;
  /** The viewer's own band. Marked on the row, never filtered on. */
  viewerLevels: number;
}) {
  const [image] = await dbRead.$queryRaw<
    { userId: number; sourceImageIds: number[] | null; remixOfId: number | null }[]
  >`
    SELECT i."userId",
           ${remixOfIdSql()} AS "remixOfId",
           ${sourceImageIdsSql()} AS "sourceImageIds"
    FROM "Image" i
    WHERE i.id = ${imageId}
  `;

  // Not an error. The post editor asks this for every image in a post, and most
  // images are not remixes — 0.2% of on-site generations carried provenance in a
  // 24h prod sample. An empty list is the ordinary answer.
  if (!image) return [];
  if (image.userId !== placerId) return [];

  // Both provenance fields. `remixOfId` is the old standard and `sourceImageIds`
  // the new one (Justin, 2026-08-27), and the old one is STILL BEING WRITTEN —
  // measured the same day, 28 old against 39 new over 8 hours, interleaved by
  // the hour with no downward trend, and zero images carrying both. So this is
  // not a legacy-data allowance that can be deleted once history ages out.
  //
  // Reading either field alone silently ignores about half of all remixes, and
  // it is invisible in testing because the half you kept still works.
  //
  // They are not interchangeable for money. `sourceImageIds` is what
  // `sanitizeProvenance` wrote after verifying the workflow, and it is the only
  // thing the free gate may key on; `remixOfId` is a weaker signal and buys a
  // paid submission only. That distinction is enforced below and again by the
  // mutation, which re-derives it rather than trusting this.
  const verifiedIds = new Set(image.sourceImageIds ?? []);
  const candidateIds = [
    ...new Set([...verifiedIds, ...(image.remixOfId != null ? [image.remixOfId] : [])]),
  ]
    .filter((id) => id !== imageId && Number.isInteger(id))
    // Bounded HERE, not trusted from the row. `sanitizeProvenance` applies
    // MAX_SOURCE_IMAGES when it MINTS a token, never at the sink, so a stored
    // `sourceImageIds` carries no bound of its own. Each host costs ~10 SQL
    // statements (space resolution, most of them on the primary) and this query
    // runs once per image card in the post editor, so an unbounded array is a
    // fan-out multiplier on a per-card read.
    .slice(0, REMIX_SOURCE_LIMIT);
  if (!candidateIds.length) return [];

  // `hostIsShowable` rather than a bare select: a host under review or taken
  // down cannot show a gallery, and offering it here would both fail on
  // submit and disclose that state to someone who only remixed the image.
  const hosts = await dbRead.$queryRaw<
    (Parameters<typeof mediaVisibleImageIds>[1][number] & { url: string; showable: boolean })[]
  >`
    SELECT i.id, i.url, ${imageMediaVisibleFields}, ${hostIsShowable()} AS showable,
      ${imageMediaVisibleColumn(viewer)} AS visible
    FROM "Image" i
    LEFT JOIN "Post" p ON p.id = i."postId"
    WHERE i.id IN (${Prisma.join(candidateIds)})
  `;
  const visibleIds = await mediaVisibleImageIds(viewer, hosts);
  const hostById = new Map(
    hosts
      .filter((host) => visibleIds.has(host.id))
      .map(({ id, url, nsfwLevel, showable }) => [id, { id, url, nsfwLevel, showable }])
  );
  // A host the viewer could not open is left out rather than marked unavailable: its gallery's
  // owner and price are not this viewer's to see. A deleted host has no row and stays, as
  // `unavailable`.
  const rowIds = new Set(hosts.map((host) => host.id));
  const hostIds = candidateIds.filter((id) => hostById.has(id) || !rowIds.has(id));
  if (!hostIds.length) return [];

  const [spaces, existing, allowance] = await Promise.all([
    // `allSettled`, not `all`: `resolvePlacementSpaceFor` THROWS when the image
    // behind a source is gone, and one rejection took the whole query with it —
    // so a single deleted source rendered the card empty, including for the
    // other, perfectly valid sources beside it. A rejected space resolves to
    // null and that source reports itself unavailable, which is what the mapper
    // below was already written to handle and could never previously reach.
    Promise.allSettled(
      hostIds.map((targetId) =>
        resolvePlacementSpaceFor({ surface: SURFACE, targetType: TARGET_TYPE, targetId })
      )
    ).then((results) =>
      results.map((result) => (result.status === 'fulfilled' ? result.value : null))
    ),
    dbRead.placement.findMany({
      where: {
        surface: SURFACE,
        targetType: TARGET_TYPE,
        targetId: { in: hostIds },
        status: { in: ['pending', 'approved'] },
        data: { path: ['imageId'], equals: imageId },
      },
      select: { targetId: true, status: true },
    }),
    getFreePlacementAllowance({ placerId }),
  ]);

  const submittedByHost = new Map(existing.map((row) => [row.targetId, row.status]));

  const usedHere = await Promise.all(
    hostIds.map((targetId) =>
      hasUsedFreePlacementOn({ placerId, surface: SURFACE, targetType: TARGET_TYPE, targetId })
    )
  );

  return hostIds.map((hostImageId, index) => {
    const space = spaces[index];
    const host = hostById.get(hostImageId);
    const submitted = submittedByHost.get(hostImageId) ?? null;

    // Free needs the VERIFIED half. A `remixOfId`-only source is a real remix
    // we cannot prove, so it is offered at the price like any other submission —
    // the mutation refuses `free` on it regardless of what this says, and the
    // card must agree with that refusal rather than offer something that fails.
    const verified = verifiedIds.has(hostImageId);
    // `freeSlotsRemaining`, not `freeSlots`: the latter is the capacity the owner
    // configured, and offering against it renders "Submit free" on a gallery
    // whose slots are already taken — the mutation then refuses under its lock.
    // Stale by construction and that is fine; the mutation re-counts. What
    // matters is not OFFERING something already visibly gone.
    const freeAvailable =
      verified &&
      !!space &&
      (space.freeSlotsRemaining ?? 0) > 0 &&
      allowance.remaining > 0 &&
      !usedHere[index];

    return {
      hostImageId,
      /**
       * Through `toQueueImage`, like every other read on this surface. Refusing
       * in the PAYLOAD is the control: `ImageGuard2`'s blur is built from the
       * viewer's own settings and never reads the domain ceiling, so a component
       * is not a gate. Without this a SFW-domain viewer was sent the URL of a
       * source rated above that domain's ceiling, and the card rendered it
       * unguarded.
       */
      image: host?.showable ? toQueueImage(host, domainLevels, viewerLevels) : null,
      ownerId: space?.ownerId ?? null,
      /**
       * Why this source cannot be submitted to, or `null` when it can. One
       * reason rather than a set of booleans: the card shows one sentence, and
       * deciding which of several to show is exactly the logic that drifts
       * between the card and the mutation.
       */
      // `!space` first: a source whose image is gone cannot resolve a space, and
      // that is the branch `allSettled` above now makes reachable.
      unavailable:
        !space || !host?.showable
          ? ('unavailable' as const)
          : space.ownerId === placerId
          ? ('own' as const)
          : space.mode !== 'review'
          ? ('closed' as const)
          : submitted
          ? ('submitted' as const)
          : // Last, because it is the only rung free can walk past. A gallery
          // that is unpriced or priced below the floor refuses every PAID
          // submission (`createRemixGallerySubmission`), so offering one here
          // draws a Submit button for 0 Buzz that the mutation then refuses.
          !freeAvailable && !paidSubmissionOpen(space.price)
          ? ('closed' as const)
          : null,
      price: space?.price ?? null,
      freeAvailable,
      /** Drives the copy: only a verified remix can be offered free. */
      verified,
    };
  });
}

export async function getRemixGalleryFreeEligibility({
  hostImageId,
  placerId,
  imageIds,
}: {
  hostImageId: number;
  placerId: number;
  /** The candidates on screen. Bounded by the schema. */
  imageIds: number[];
}) {
  const [allowance, usedHere, verified, teamWaiver] = await Promise.all([
    getFreePlacementAllowance({ placerId }),
    hasUsedFreePlacementOn({
      placerId,
      surface: SURFACE,
      targetType: TARGET_TYPE,
      targetId: hostImageId,
    }),
    imageIds.length
      ? dbRead.$queryRaw<{ id: number }[]>`
          SELECT i.id
          FROM "Image" i
          WHERE i.id IN (${Prisma.join(imageIds)})
            AND i."userId" = ${placerId}
            -- The same fact the mutation gates on, through the same expression
            -- rather than a second reading of the same JSON: ids that
            -- sanitizeProvenance wrote after verifying a signed token or the
            -- workflow itself. A submitter editing their own image's meta cannot
            -- put one here, which is what makes the free gate mean anything.
            AND ${hostImageId} = ANY(${sourceImageIdsSql()})
        `
      : [],
    getTeamWaiverStanding({ hostImageId, placerId }),
  ]);

  return {
    allowance,
    /** Free is once per gallery per placer, ever — not once per day. */
    usedHere,
    verifiedImageIds: verified.map((row) => row.id),
    /**
     * Null when no event waives this gallery's price for this placer. Applies
     * only to a verified remix, as free does: `verifiedImageIds` says which.
     */
    teamWaiver,
  };
}

/**
 * A listing like the rest of the eligibility: the mutation re-decides under its lock. A failure
 * reads as no waiver, so the event layer cannot take the free option down with it.
 */
export const getTeamWaiverStanding = (input: { hostImageId: number; placerId: number }) =>
  readTeamWaiverStanding(input).catch((error) => {
    logToAxiom({
      name: 'remix-gallery',
      type: 'error',
      message: 'team waiver standing failed; shown as no waiver',
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  });

async function readTeamWaiverStanding({
  hostImageId,
  placerId,
}: {
  hostImageId: number;
  placerId: number;
}) {
  const space = await resolvePlacementSpaceFor({
    surface: SURFACE,
    targetType: TARGET_TYPE,
    targetId: hostImageId,
  });
  if (space.mode !== 'review' || space.ownerId === placerId) return null;
  const waiver = await findTeamRemixWaiver({
    placerId,
    ownerId: space.ownerId,
    hostImageId,
    db: dbRead,
  });
  if (!waiver) return null;
  // Display only, off the claim's lock, like the free allowance beside it.
  const used = await countPlacements(
    (
      await loadKyselyDb()
    ).kyselyRead,
    teamWaivedWhere(freePlacementsTodayWhere(placerId))
  );
  return {
    team: waiver.team,
    remaining: Math.max(waiver.perDay - used, 0),
    /** Midnight UTC ending the current day. */
    resetsAt: new Date(freePlacementDayStart().getTime() + 24 * 3_600_000),
  };
}

/**
 * Whether a throw from the host lookup means the host is GONE, as opposed to the
 * database being briefly unhappy.
 *
 * Matched on the message `loadHostImage` raises rather than on the error class,
 * because it is a `TRPCError` like several transient wrappers are. A miss here
 * fails SAFE: an unrecognised error leaves the row pending on its existing
 * deadline instead of refunding it.
 */
const isMissingHostError = (error: unknown) =>
  error instanceof Error && /no longer exists/i.test(error.message);

/**
 * Refunds one unready submission, and never lets its failure reach the batch.
 *
 * `settlePlacement` is a Buzz call and can reject on transport alone. Uncaught,
 * one rejecting row aborts the run — and because selection is deterministic and
 * `ORDER BY pl.id ASC`, that same row is re-read first on every tick, so nothing
 * behind it is ever processed again. Both pre-existing settle loops
 * (`expirePlacements`, `sweepDeletedRemixGallerySubmissions`) catch per row and
 * log for exactly this reason; this was the third such loop and the only one
 * that did not.
 *
 * Swallowing is safe here because the row keeps its `expiresAt`: a refund missed
 * now is made by the expiry sweep later, so the failure costs a delay rather
 * than the money.
 */
async function refundUnreadySubmission(placementId: number, data: RemixGalleryPlacementData) {
  try {
    await markUndeliverable(placementId, data);
    // `settled: false` means this lost the claim race to the expiry sweep or the
    // deleted-image sweep, which all claim on `WHERE status = 'pending'`. Both
    // pre-existing loops count `result.settled` rather than the call returning;
    // counting the call would report refunds nobody made, which is the number an
    // operator reads to decide whether this job is working.
    const result = await settlePlacement({ placementId, action: 'expire' });
    return result.settled;
  } catch (error) {
    logToAxiom({
      name: 'remix-gallery',
      type: 'error',
      message: 'readiness refund failed',
      placementId,
      error: (error as Error).message,
    });
    return false;
  }
}

/**
 * Records that a submission was refused for something about the IMAGE, not by a
 * deadline passing.
 *
 * Both end as `expired` with the same full refund, and only this tells them
 * apart. The difference is what the placer is told: we took their money and
 * could not deliver, versus they never published and it timed out. Justin's
 * call, 2026-08-27 — the notification is for the first case only, so the second
 * stays as silent as every other expiry.
 *
 * Written BEFORE the settle so the notification query, which reads the row after
 * it is resolved, cannot see a settled row that has not been marked yet.
 */
async function markUndeliverable(placementId: number, data: RemixGalleryPlacementData) {
  await dbWrite.placement.update({
    where: { id: placementId },
    data: { data: { ...data, undeliverable: true } as Prisma.InputJsonValue },
  });
}

/**
 * Starts the clock on submissions whose image has since gone live, and refunds
 * the ones whose image never will.
 *
 * A submission paid for from the post editor is charged before its image is
 * finished — the post may still be a draft, the scan may still be running. Those
 * rows carry `awaitingReadiness` and are invisible to the owner, because the
 * queue selects on `queueImageIsListable`. This is the pass that resolves them.
 *
 * 🔴 Why the clock is restamped rather than set once at creation: `expiresAt` on
 * one of these rows is the window to get the image LIVE, not the owner's window
 * to answer. Leaving the original deadline would spend the owner's 48 hours on
 * the submitter's drafting time, and a post drafted overnight would reach the
 * queue with hours left on a clock the owner never saw start. Justin's call,
 * 2026-08-27: the clock starts when the post is published AND the image is fully
 * accessible.
 *
 * The refusals here are the ones that could not be made at submission because
 * they need a finished image — the rating comparison above all, since an
 * unscanned image has no rating and every content rule reads that as "no". A
 * failure refunds in full: `expired` returns the whole escrow to the placer with
 * no decline fee, which is right because nobody declined them.
 */
export async function startReadyRemixSubmissionClocks({ limit = 200 }: { limit?: number } = {}) {
  // Selected in SQL, already joined to the image, so a batch contains only rows
  // this pass can ACT on. Fetching every awaiting row and skipping the unready
  // ones in memory starves the queue: `drain` re-runs while `considered` fills
  // the batch, so 200 drafts waiting to be published would be re-read every tick
  // forever and any row behind them would never be reached at all.
  const actionable = await dbWrite.$queryRaw<
    {
      id: number;
      targetId: number;
      imageId: number | null;
      nsfwLevel: number | null;
      doomed: boolean | null;
      listable: boolean | null;
      needsReview: string | null;
      data: RemixGalleryPlacementData;
    }[]
  >`
    SELECT pl.id,
           pl."targetId",
           pl.data,
           -- From the JOINED row, not from pl.data: the placement always carries
           -- an imageId, so deriving it from the payload can never be NULL and
           -- the deleted-image branch below would be dead code. This is NULL
           -- exactly when the image is gone, which is what that branch tests.
           img.id AS "imageId",
           img."nsfwLevel",
           img."needsReview",
           (img."tosViolation" OR img.minor OR img.poi OR img.ingestion = 'Blocked'
             OR ${imageRestrictedSql({ alias: 'img' })}) AS doomed,
           -- 🔴 The alias MUST NOT be "i". queueImageIsListable declares its own
           -- FROM "Image" i internally, so passing i.id from an outer alias named
           -- i is captured by the inner one: the correlation degenerates to
           -- i.id = i.id, the EXISTS becomes "does any listable image exist on
           -- the site", and the whole filter is a constant TRUE. That shipped
           -- once and refunded every still-scanning submission within five
           -- minutes. Every other call site passes a pl.* expression and cannot
           -- collide; this is the only one that names an Image alias.
           ${queueImageIsListable(Prisma.sql`img.id`)} AS listable
    FROM "Placement" pl
    -- LEFT, so a submission whose image was DELETED still comes back and is
    -- refunded. An inner join would drop it, and the row would sit pending until
    -- its deadline with the placer's Buzz held for an image that no longer exists.
    LEFT JOIN "Image" img ON img.id = (pl.data ->> 'imageId')::int
    WHERE pl.surface = ${SURFACE}
      AND pl."targetType" = ${TARGET_TYPE}
      AND pl.status = 'pending'
      AND pl.data ->> 'awaitingReadiness' = 'true'
      AND (
        img.id IS NULL
        OR (img."tosViolation" OR img.minor OR img.poi OR img.ingestion = 'Blocked')
        OR ${imageRestrictedSql({ alias: 'img' })}
        OR ${queueImageIsListable(Prisma.sql`img.id`)}
      )
      -- A row waiting on a moderator is selected ONCE, to be marked, and then
      -- stops matching. Without this it matches every tick forever: the loop
      -- cannot act on it, so it fills the batch, drain re-runs over the same
      -- ids, and nothing behind them is ever reached. That is the same
      -- starvation the SQL selection exists to prevent, reintroduced by the
      -- skip. If the review clears, needsReview goes NULL and the row is
      -- selected again to have its clock started and its marker removed.
      AND (img."needsReview" IS NULL OR pl.data ->> 'undeliverable' IS NULL)
      -- Scheduled posts are published in the FUTURE. queueImageIsListable only
      -- tests publishedAt IS NOT NULL, but the gallery renders on
      -- publishedAt < now(), so without this the owner's clock starts and the
      -- escrow settles for an entry nobody can see yet.
      AND (img.id IS NULL OR NOT EXISTS (
        SELECT 1 FROM "Post" sp WHERE sp.id = img."postId" AND sp."publishedAt" > now()
      ))
    ORDER BY pl.id ASC
    LIMIT ${limit}
  `;
  if (!actionable.length) return { considered: 0, started: 0, refunded: 0, marked: 0 };

  const config = await getPlacementConfig();
  const expiryHours = config.expiryHours(SURFACE);
  let started = 0;
  let refunded = 0;
  // Counted because a marked row LEAVES the selection set: the WHERE excludes
  // `needsReview` rows that already carry the marker. `drain` decides whether to
  // keep going from rows that left, so leaving this out stops the pass after one
  // batch whenever any row took this branch, which is the common outcome for them.
  let marked = 0;

  for (const row of actionable) {
    // Deleted outright, or a moderation verdict landed. Neither resolves by
    // waiting, so the money goes back now rather than at the deadline.
    if (!row.imageId || row.doomed) {
      if (await refundUnreadySubmission(row.id, row.data)) refunded++;
      continue;
    }

    // Belt and braces, and deliberately not redundant: the WHERE clause above is
    // what keeps the batch small, but a unit test cannot execute SQL, so a
    // regression in that clause is invisible to every test in this file. This
    // check is the one a test can see — and the last time it was removed as
    // "already handled in SQL", an alias bug made the SQL clause inert and
    // nothing caught it.
    if (!row.listable && !row.doomed && row.imageId) continue;

    // Scanned, but a moderator has to look at it. The same rule the mutation
    // applies to an already-scanned image — without this, submitting BEFORE the
    // scan finishes walks past a gate that submitting after it enforces.
    //
    // Left pending rather than refunded, because a review can clear and then the
    // submission is fine. But it is MARKED, so when the deadline does pass the
    // ordinary expiry sweep produces an EXPLAINED refund rather than a silent
    // one: the placer paid, we never delivered, and their Buzz reappearing with
    // no message is the exact case the undelivered notification exists for.
    // Measured 2026-08-27: needsReview p90 age is 146h against a 48h window, so
    // this is the common outcome for these rows rather than a corner.
    if (row.needsReview) {
      // Caught for the reason `refundUnreadySubmission`'s docblock gives: an
      // uncaught write here aborts the batch, and the row is re-read first on
      // every tick because selection is `ORDER BY pl.id ASC`, so one transient
      // failure wedges everything behind it permanently.
      if (!row.data.undeliverable)
        await markUndeliverable(row.id, row.data)
          .then(() => {
            marked++;
          })
          .catch((error) =>
            logToAxiom({
              name: 'remix-gallery',
              type: 'error',
              message: 'marking a review-blocked submission undeliverable failed',
              placementId: row.id,
              error: (error as Error).message,
            })
          );
      continue;
    }

    // Per row, and caught: `loadHostImage` THROWS when the host is gone, so an
    // uncaught call here aborts the whole batch — and because the row stays
    // pending and awaiting, the next tick reads it again and throws again, every
    // five minutes, with no clock ever started and no refund ever issued.
    let host: Awaited<ReturnType<typeof loadHostImage>> | null = null;
    let space: Awaited<ReturnType<typeof resolvePlacementSpaceFor>> | null = null;
    try {
      [space, host] = await Promise.all([
        resolvePlacementSpaceFor({
          surface: SURFACE,
          targetType: TARGET_TYPE,
          targetId: row.targetId,
        }),
        loadHostImage(row.targetId),
      ]);
    } catch (error) {
      // ONLY a missing host is terminal. The catch used to swallow everything,
      // so a Postgres blip inside either call refunded a healthy submission and
      // told the placer we could not deliver it — converting a transient fault
      // into an irreversible one. Anything else is left pending: the row keeps
      // its deadline, and the next tick retries.
      if (!isMissingHostError(error)) continue;
      if (await refundUnreadySubmission(row.id, row.data)) refunded++;
      continue;
    }

    // Now that there IS a rating, the comparison that was deferred at submission.
    //
    // `nsfwLevel` is typed nullable because the LEFT JOIN makes it so, and that
    // is not pedantry: it was previously declared non-null while arriving null
    // for a deleted image, and the refund for that case worked only because a
    // null happened to fail this rule. That is the right outcome reached by the
    // wrong route, and it breaks silently the next time this branch is edited.
    // The deleted case is handled explicitly above; a null here now refuses
    // deliberately rather than incidentally.
    const allowed =
      row.nsfwLevel != null &&
      host.showable &&
      remixGalleryLevelAllowed({
        rule: remixGalleryContentRule(space.settings),
        submissionLevel: row.nsfwLevel,
        hostLevel: host.nsfwLevel,
        hostMinor: host.minor,
      });

    if (!allowed) {
      if (await refundUnreadySubmission(row.id, row.data)) refunded++;
      continue;
    }

    // Both markers go. `undeliverable` may have been set on an earlier tick while
    // the image was under review; the review cleared, so the row is deliverable
    // after all and must not keep a flag that would later have the expiry sweep
    // announce a failure that did not happen.
    const {
      awaitingReadiness: _cleared,
      undeliverable: _wasFlagged,
      ...strippedOfMarker
    } = row.data;
    // The marker is cleared in the same statement that starts the clock, so a
    // second pass cannot extend a deadline that is already running. `updateMany`
    // with the marker still in the WHERE makes that a no-op rather than a race.
    const claimed = await dbWrite.placement.updateMany({
      where: { id: row.id, status: 'pending', data: { path: ['awaitingReadiness'], equals: true } },
      data: {
        // The owner's pending alert goes out from this moment, not from submission.
        data: {
          ...strippedOfMarker,
          readyAt: new Date().toISOString(),
        } satisfies RemixGalleryPlacementData as Prisma.InputJsonValue,
        expiresAt: new Date(Date.now() + expiryHours * 3_600_000),
      },
    });
    if (claimed.count) started++;
  }

  return { considered: actionable.length, started, refunded, marked };
}

/**
 * The owner's review queue for this surface.
 *
 * Submissions whose image has since been deleted or unpublished are dropped: the
 * owner cannot judge what they cannot see, and the escrow behind those is
 * released by the expiry sweep rather than by an owner decision.
 */
export async function getPendingRemixGallerySubmissions({
  ownerId,
  hostImageId,
  limit = PLACEMENT_QUEUE_PAGE_SIZE,
  cursor,
  domainLevels,
  viewerLevels,
}: {
  ownerId: number;
  /** Levels this domain may serve. Rows above it come back without their asset. */
  domainLevels: number;
  /** The viewer own band. Marked on each row, never filtered on. */
  viewerLevels: number;
  /**
   * Scopes the queue to one gallery. Filtering client-side instead meant an
   * owner with 50 submissions elsewhere saw "nothing waiting" on an image that
   * had some: the limit truncated the list before the filter ever ran.
   */
  hostImageId?: number;
  limit?: number;
  cursor?: string | null;
}) {
  const keyset = parsePlacementQueueCursor(cursor);

  // Selected in SQL rather than paged and then filtered in memory. Filtering
  // after the fact pages over rows the queue cannot render: a queue of 66 whose
  // first 50 are unlistable returned 4 items with a cursor — "4+" over a page
  // size of 50 — and "load more" then produced 2. The page is now 50 listable
  // rows or the end of the queue, and `hasNextPage` means what it says.
  const listable = await dbRead.$queryRaw<{ id: number; createdAt: Date }[]>`
    SELECT pl.id, pl."createdAt"
    FROM "Placement" pl
    WHERE pl.surface = ${SURFACE}
      AND pl."ownerId" = ${ownerId}
      AND pl.status = 'pending'
      ${
        hostImageId
          ? Prisma.sql`AND pl."targetType" = ${TARGET_TYPE} AND pl."targetId" = ${hostImageId}`
          : Prisma.empty
      }
      ${
        keyset
          ? Prisma.sql`AND (pl."createdAt" > ${keyset.createdAt}
              OR (pl."createdAt" = ${keyset.createdAt} AND pl.id > ${keyset.id}))`
          : Prisma.empty
      }
      AND ${queueImageIsListable(Prisma.sql`(pl.data ->> 'imageId')::int`)}
      AND ${queueImageIsListable(Prisma.sql`pl."targetId"`)}
      AND ${submissionShownToOwner(ownerId)}
    ORDER BY pl."createdAt" ASC, pl.id ASC
    LIMIT ${limit + 1}
  `;

  const page = listable.slice(0, limit);
  const nextCursor =
    listable.length > limit ? encodePlacementQueueCursor(page[page.length - 1]) : null;
  if (!page.length) return { items: [], nextCursor };

  const rows = await dbRead.placement.findMany({
    where: { id: { in: page.map((row) => row.id) } },
    select: {
      id: true,
      targetId: true,
      placerId: true,
      amount: true,
      // Without it the queue cannot tell a free submission from a paid one, and
      // the earnings below — both computed from `amount`, which a free row
      // pins at 0 — render as "+0 Buzz" on approve AND decline. That is the
      // decision surface for the whole free tier telling a creator they earn
      // nothing, on the same row the free notification told them was a gift.
      free: true,
      data: true,
      createdAt: true,
      expiresAt: true,
      placer: { select: userWithCosmeticsSelect },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });

  const entries = rows.filter((row) => isRemixGalleryPlacementData(row.data));
  const imageIds = entries.map((row) => (row.data as RemixGalleryPlacementData).imageId);
  if (!imageIds.length) return { items: [], nextCursor };

  // The host image rides along in the same fetch: the reviewer is judging a
  // remix against what it remixed, and a queue that shows only the submission
  // asks them to decide from memory. Same visibility filter either way — an
  // owner's own image reaching this list unpublished or unscanned renders as a
  // placeholder rather than as content this query vouched for.
  const lookupIds = [...new Set([...imageIds, ...entries.map((row) => row.targetId)])];

  const images = await dbRead.$queryRaw<
    {
      id: number;
      url: string;
      width: number | null;
      height: number | null;
      type: MediaType;
      // Carried because the review queue renders these through the shared image
      // card, which needs it to size and decode the media.
      metadata: MixedObject | null;
      nsfwLevel: number;
    }[]
  >`
    SELECT i.id, i.url, i.width, i.height, i.type, i.metadata, i."nsfwLevel"
    FROM "Image" i
    JOIN "Post" p ON p.id = i."postId"
    WHERE i.id IN (${Prisma.join(lookupIds)})
      AND p."publishedAt" IS NOT NULL
      AND i.ingestion = 'Scanned'
      AND NOT i."tosViolation"
        AND NOT i.minor
        AND NOT i.poi
  `;
  const byId = new Map(images.map((image) => [image.id, image]));

  // What each answer actually pays the owner, computed per row with the same
  // helpers the settlement uses. The row's own `amount` rather than the space's
  // current price — the price can move after a submission — and the live rates
  // rather than the defaults, so the number on the button is the number paid.
  const config = await getPlacementConfig();
  const shares = config.approvalShares(SURFACE);
  const declineFeeRate = config.declineFeeRate(SURFACE);

  return {
    items: entries
      .map((row) => ({
        ...row,
        data: row.data as RemixGalleryPlacementData,
        image: toQueueImage(
          byId.get((row.data as RemixGalleryPlacementData).imageId),
          domainLevels,
          viewerLevels
        ),
        targetImage: toQueueImage(byId.get(row.targetId), domainLevels, viewerLevels),
        // `null` on a free row rather than the zeroes the arithmetic produces.
        // Nothing was paid in, so there is no split and no decline fee — and a
        // "+0 Buzz" chip does not say that, it says this creator earns nothing
        // for accepting, which is both false in spirit and about to be false in
        // fact once the accept reward lands. The absence is what lets the queue
        // render something else instead of a number.
        earnings: row.free
          ? null
          : {
              approve: splitPlacementPayment({
                amount: row.amount,
                outcome: 'approved',
                declineFeeRate,
                sellerShare: shares.seller,
                platformShare: shares.platform,
              }).toOwner,
              decline: declineFeeAmount(row.amount, declineFeeRate),
            },
      }))
      // Both halves, for the same reason: the owner cannot judge a remix they
      // cannot see, and cannot judge it against a host that no longer renders.
      // `countListablePendingSubmissions` applies the identical pair, so the
      // badge and this list cannot disagree.
      .filter((row) => row.image && row.targetImage),
    nextCursor,
  };
}

/**
 * The submitter's own view, so they can find and withdraw what they sent.
 *
 * Returns every row even when its image doesn't resolve. Filtering to visible
 * content like the owner queue above does would hide a submitter's own pending
 * row — and the withdraw that returns their escrow — the moment their image was
 * unpublished or flagged.
 */
export async function getMyRemixGallerySubmissions({
  placerId,
  limit = REMIX_GALLERY_QUEUE_LIMIT,
  domainLevels,
  viewerLevels,
}: {
  placerId: number;
  limit?: number;
  /** Levels this domain may serve. Rows above it come back without their asset. */
  domainLevels: number;
  /** The viewer own band. Marked on each row, never filtered on. */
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
      // The submitter's side of the same problem the owner queue had: `amount`
      // is 0 on a free row, so without this every Buzz figure and every "your
      // Buzz is on its way back" renders about money that never moved.
      free: true,
      data: true,
      createdAt: true,
      expiresAt: true,
      owner: { select: { id: true, username: true, image: true } },
    },
    orderBy: { createdAt: 'desc' },
    take: limit,
  });

  const imageIds = rows
    .filter((row) => isRemixGalleryPlacementData(row.data))
    .map((row) => (row.data as RemixGalleryPlacementData).imageId);

  const images = imageIds.length
    ? await dbRead.$queryRaw<
        {
          id: number;
          url: string;
          width: number | null;
          height: number | null;
          type: MediaType;
          metadata: MixedObject | null;
          nsfwLevel: number;
        }[]
      >`
        SELECT i.id, i.url, i.width, i.height, i.type, i.metadata, i."nsfwLevel"
        FROM "Image" i
        WHERE i.id IN (${Prisma.join(imageIds)})
      `
    : [];
  const byId = new Map(images.map((image) => [image.id, image]));

  // The host image is someone else's, so unlike the submitter's own image above
  // it is fetched under the same visibility filter the public feed applies. A
  // host that fails it renders as a placeholder; the row stays either way,
  // because the withdraw beside it is the only route back to the escrow.
  const targetIds = [...new Set(rows.map((row) => row.targetId))];
  const targetImages = targetIds.length
    ? await dbRead.$queryRaw<
        {
          id: number;
          url: string;
          width: number | null;
          height: number | null;
          type: MediaType;
          metadata: MixedObject | null;
          nsfwLevel: number;
        }[]
      >`
        SELECT i.id, i.url, i.width, i.height, i.type, i.metadata, i."nsfwLevel"
        FROM "Image" i
        JOIN "Post" p ON p.id = i."postId"
        WHERE i.id IN (${Prisma.join(targetIds)})
          AND p."publishedAt" IS NOT NULL
          -- Four clauses the public rules carry and this copy did not. Each
          -- admitted a host the submitter could still see after its owner had
          -- stopped showing it to anybody else. (No backticks below: a template
          -- literal ends at the first one.)
          --   now() - a scheduled post carries a non-null FUTURE publishedAt,
          --   so IS NOT NULL served it ahead of its own publish time;
          --   availability - a post inherits it from the model version, so it
          --   can be published AND private;
          --   needsReview / acceptableMinor - a moderator flag leaves ingestion
          --   at 'Scanned', so neither is implied by the ingestion clause below.
          AND p."publishedAt" < now()
          -- ::"Availability" for the same reason as in entryIsVisible: an
          -- uncast bound parameter is text, and "Availability" <> text is not
          -- an operator Postgres has (SQLSTATE 42883).
          AND p."availability" != ${Availability.Private}::"Availability"
          AND i.ingestion = 'Scanned'
          AND i."needsReview" IS NULL
          AND NOT i."acceptableMinor"
          AND NOT i."tosViolation"
          AND NOT i.minor
          AND NOT i.poi
      `
    : [];
  const targetById = new Map(targetImages.map((image) => [image.id, image]));

  return rows.map((row) => ({
    ...row,
    image: isRemixGalleryPlacementData(row.data)
      ? toQueueImage(
          byId.get((row.data as RemixGalleryPlacementData).imageId),
          domainLevels,
          viewerLevels
        )
      : null,
    targetImage: toQueueImage(targetById.get(row.targetId), domainLevels, viewerLevels),
  }));
}
