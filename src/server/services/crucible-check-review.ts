import { Prisma } from '@prisma/client';
import { escapeRegExp } from 'lodash-es';
import { dbRead, dbWrite } from '~/server/db/client';
import { FLIPT_FEATURE_FLAGS, isFlipt, readFliptBoolean } from '~/server/flipt/client';
import { getEffectiveBrowsingLevel } from '~/server/games/daily-challenge/challenge-visibility';
import { logToAxiom } from '~/server/logging/client';
import { visibleEntryImageSql } from '~/server/services/crucible-entry-sql';
import {
  isUsableStartingImage,
  startingImageSelect,
} from '~/server/services/crucible-starting-image-rules';
import {
  ownerRemovalReasonText,
  removeCrucibleEntryFromReviewQueue,
  sendCrucibleNotification,
} from '~/server/services/crucible.service';
import {
  throwAuthorizationError,
  throwBadRequestError,
  throwNotFoundError,
} from '~/server/utils/errorHandling';
import type { CrucibleReviewCheck } from '~/shared/constants/crucible.constants';
import { NotificationCategory } from '~/server/common/enums';
import { CrucibleStatus } from '~/shared/utils/prisma/enums';
import {
  canSeeCrucibleEntryDetails,
  crucibleOwnerRemovalReasons,
  type CrucibleOwnerRemovalReason,
} from '~/utils/crucible-helpers';
import { Flags } from '~/shared/utils/flags';

export const STARTING_IMAGE_REMOVAL_REASON = "Doesn't edit one of this crucible's starting images";

/** Where each check keeps its flag in `CrucibleEntry.referenceDetail`. */
const FLAG_KEY = { 'starting-image': 'flag', theme: 'themeFlag' } as const satisfies Record<
  CrucibleReviewCheck,
  string
>;
type FlagKey = (typeof FLAG_KEY)[CrucibleReviewCheck];

export type FlagReview = {
  decision: 'keep' | 'remove' | 'reported';
  /** A Remove claimed but not yet carried out; a later Remove resumes it. */
  state?: 'removing';
  by?: number;
  role?: 'owner' | 'moderator';
  reason?: string;
  at: string;
};

export type StartingImageFlag = {
  verdict: string;
  mode: string;
  at: string;
  /** Each judge's verdict and per-entry reason; no model names. */
  judges: { verdict: string; reason: string; matchedImageId: number | null }[];
  review?: FlagReview;
};

export type ThemeFlag = {
  verdict: string;
  mode: string;
  at: string;
  theme: string;
  score: number | null;
  summary: string;
  review?: FlagReview;
};

type EntryFlags = { flag?: StartingImageFlag; themeFlag?: ThemeFlag };

const flagsOf = (detail: unknown): EntryFlags =>
  detail && typeof detail === 'object' && !Array.isArray(detail) ? (detail as EntryFlags) : {};

export const isReviewQueueOn = (crucibleId: number) =>
  isFlipt(FLIPT_FEATURE_FLAGS.CRUCIBLE_CHECK_REVIEW_QUEUE, String(crucibleId));

async function crucibleIdsWithQueueOn(crucibleIds: number[]) {
  const on = await Promise.all(crucibleIds.map((id) => isReviewQueueOn(id)));
  return crucibleIds.filter((_, i) => on[i]);
}

/** Sets a check's flag on an entry. Never replaces one already there: it may carry a review. */
export const setEntryFlag = (
  entryId: number,
  check: CrucibleReviewCheck,
  flag: StartingImageFlag | ThemeFlag
) => {
  const key = FLAG_KEY[check];
  return dbWrite.$executeRaw`
    UPDATE "CrucibleEntry"
    SET "referenceDetail" = COALESCE("referenceDetail", '{}'::jsonb)
      || jsonb_build_object(${key}::text, ${JSON.stringify(flag)}::jsonb)
    WHERE id = ${entryId}
      AND NOT (COALESCE("referenceDetail", '{}'::jsonb) ? ${key})
  `;
};

/**
 * Sets a review on a flag that has none. Returns false when it is not flagged, already reviewed, or
 * withdrawn: a withdrawal forfeits the fee to the pool, which a Remove would refund outside the
 * owner's cap. `withdrawCrucibleEntry` refuses an entry being removed, so the two serialise here.
 */
async function claimReview(entryId: number, key: FlagKey, review: FlagReview) {
  const rows = await dbWrite.$queryRaw<{ id: number }[]>`
    UPDATE "CrucibleEntry"
    SET "referenceDetail" = jsonb_set("referenceDetail", ARRAY[${key}, 'review'], ${JSON.stringify(
    review
  )}::jsonb)
    WHERE id = ${entryId}
      AND "imageId" IS NOT NULL
      AND "referenceDetail" ? ${key}
      AND NOT ("referenceDetail" -> ${key}) ? 'review'
    RETURNING id
  `;
  return rows.length > 0;
}

/** Takes back a claim matching `match`, so the flag is back in the queue. */
const releaseReview = (entryId: number, key: FlagKey, match: Partial<FlagReview>) =>
  dbWrite.$executeRaw`
    UPDATE "CrucibleEntry"
    SET "referenceDetail" = "referenceDetail" #- ARRAY[${key}, 'review']
    WHERE id = ${entryId}
      AND "referenceDetail" -> ${key} -> 'review' @> ${JSON.stringify(match)}::jsonb
  `;

const CHECK_LABEL: Record<CrucibleReviewCheck, string> = {
  'starting-image': 'starting-image check',
  theme: 'theme review',
};

const describeReview = (review: FlagReview) =>
  review.decision === 'reported'
    ? 'it was handed to moderators'
    : review.state === 'removing'
    ? 'it is being removed'
    : review.decision === 'keep'
    ? 'it was kept'
    : 'it was removed';

function removalReasonText(
  check: CrucibleReviewCheck,
  reason?: CrucibleOwnerRemovalReason,
  note?: string
) {
  if (!reason)
    return check === 'starting-image'
      ? STARTING_IMAGE_REMOVAL_REASON
      : crucibleOwnerRemovalReasons['off-topic'];
  return ownerRemovalReasonText(reason, note);
}

/**
 * Keeps or removes one check-flagged entry. Only a flag with no review yet can be decided, by the
 * crucible's owner or a moderator: the decision is claimed on the flag first, so of two concurrent
 * calls one wins. A Remove is the owner's (uncapped) or a moderator's removal. If its first attempt
 * throws before the refund is attempted, the claim is taken back; otherwise the claim stays 'removing',
 * and the next Remove or `resumeStaleRemovals` finishes it, even once the image is deleted.
 */
export async function reviewFlaggedEntry({
  entryId,
  check,
  decision,
  reason,
  note,
  userId,
  isModerator,
}: {
  entryId: number;
  check: CrucibleReviewCheck;
  decision: 'keep' | 'remove';
  reason?: CrucibleOwnerRemovalReason;
  note?: string;
  userId: number;
  isModerator: boolean;
}) {
  const key = FLAG_KEY[check];
  // primary: claimReview writes the flag there next.
  const entry = await dbWrite.crucibleEntry.findUnique({
    where: { id: entryId },
    select: {
      crucibleId: true,
      userId: true,
      referenceDetail: true,
      crucible: { select: { userId: true } },
    },
  });
  if (!entry) throw throwNotFoundError('Entry not found');
  const isOwner = entry.crucible.userId === userId;
  if (!isOwner && !isModerator)
    throw throwAuthorizationError('Only the crucible owner or a moderator can review its entries');
  if (!(await isReviewQueueOn(entry.crucibleId)))
    throw throwBadRequestError("This crucible's check review queue is off");
  if (!flagsOf(entry.referenceDetail)[key])
    throw throwBadRequestError(`The ${CHECK_LABEL[check]} didn't flag this entry`);
  if (entry.userId === userId) throw throwBadRequestError("You can't review your own entry");

  const reasonText = decision === 'remove' ? removalReasonText(check, reason, note) : undefined;
  const review: FlagReview = {
    decision,
    ...(decision === 'remove' && { state: 'removing' as const, reason: reasonText }),
    by: userId,
    role: isOwner ? 'owner' : 'moderator',
    at: new Date().toISOString(),
  };
  let resuming = false;
  if (!(await claimReview(entryId, key, review))) {
    // primary: show the review that just won the claim.
    const current = await dbWrite.crucibleEntry.findUnique({
      where: { id: entryId },
      select: { imageId: true, referenceDetail: true },
    });
    const existing = flagsOf(current?.referenceDetail)[key]?.review;
    // Its image may have been deleted after the refund was paid: it still has to be finished.
    resuming =
      decision === 'remove' && existing?.decision === 'remove' && existing.state === 'removing';
    if (!resuming)
      throw throwBadRequestError(
        current?.imageId === null
          ? 'This entry has been withdrawn'
          : existing
          ? `Already reviewed: ${describeReview(existing)}`
          : `The ${CHECK_LABEL[check]} didn't flag this entry`
      );
  }
  if (decision === 'keep') return { entryId, check, decision, refundedAmount: 0 };

  let refundAttempted = false;
  try {
    const removed = await removeCrucibleEntryFromReviewQueue({
      entryId,
      userId,
      isOwner,
      check,
      reasonText: reasonText!,
      onRefund: () => {
        refundAttempted = true;
      },
      resuming,
    });
    return { entryId, check, decision, refundedAmount: removed.refundedAmount };
  } catch (error) {
    // A released claim lets a Keep or a withdrawal leave a refunded fee counted in the pool.
    if (refundAttempted || resuming) throw error;
    await releaseReview(entryId, key, { state: 'removing' }).catch((releaseError) =>
      logToAxiom({
        type: 'error',
        name: 'crucible-review-claim-release-failed',
        entryId,
        payload: { check },
        message: releaseError instanceof Error ? releaseError.message : String(releaseError),
      })
    );
    throw error;
  }
}

type QueueImage = { id: number; nsfwLevel: number; url: string | null; hidden: boolean };

export type FlaggedEntry = {
  crucibleId: number;
  crucibleName: string;
  endAt: Date | null;
  entryId: number;
  /** Null while judging is blind to this viewer (`canSeeCrucibleEntryDetails`). */
  entrantId: number | null;
  entrantUsername: string | null;
  check: CrucibleReviewCheck;
  verdict: string;
  mode: string;
  flaggedAt: string;
  /** A Remove that was claimed but not finished: Remove again to finish it. */
  removing: boolean;
  judges?: { verdict: string; reason: string }[];
  theme?: string;
  themeScore?: number | null;
  themeSummary?: string;
  image: QueueImage;
  startingImage: QueueImage | null;
};

type FlaggedRow = {
  entryId: number;
  crucibleId: number;
  crucibleName: string;
  crucibleNsfwLevel: number;
  crucibleStatus: CrucibleStatus;
  endAt: Date | null;
  entrantId: number;
  username: string | null;
  imageId: number;
  url: string;
  nsfwLevel: number;
  detail: EntryFlags;
};

const openFlagSql = (key: FlagKey) => Prisma.sql`(ce."referenceDetail" ? ${key}
  AND (NOT (ce."referenceDetail" -> ${key}) ? 'review'
    OR ce."referenceDetail" -> ${key} -> 'review' ->> 'state' = 'removing'))`;

const isOpen = (flag?: { review?: FlagReview }) =>
  !!flag && (!flag.review || flag.review.state === 'removing');

/**
 * Check-flagged entries still to be decided, one item per flag, in running crucibles whose queue is on:
 * the caller's own crucibles, one crucible (its owner or a moderator), or every crucible (moderators).
 * An entry image is listed only while anyone may see it (as the entries grid); one outside the
 * viewer's browsing level comes back `hidden` with no URL, and the same goes for the starting image
 * it matched. Paged by entry, so a page holds up to two items per entry.
 */
export async function getFlaggedEntries({
  crucibleId,
  scope = 'owned',
  cursor,
  limit,
  browsingLevel,
  userId,
  isModerator,
  isGreen,
}: {
  crucibleId?: number;
  scope?: 'owned' | 'all';
  cursor?: number;
  limit: number;
  browsingLevel: number;
  userId: number;
  isModerator: boolean;
  isGreen: boolean;
}) {
  if (scope === 'all' && !crucibleId && !isModerator)
    throw throwAuthorizationError('Only moderators can list every crucible');
  let crucibleIds: number[];
  if (crucibleId) {
    const crucible = await dbRead.crucible.findUnique({
      where: { id: crucibleId },
      select: { userId: true },
    });
    if (!crucible) throw throwNotFoundError('Crucible not found');
    if (crucible.userId !== userId && !isModerator)
      throw throwAuthorizationError(
        'Only the crucible owner or a moderator can review its entries'
      );
    crucibleIds = [crucibleId];
  } else {
    const crucibles = await dbRead.crucible.findMany({
      where: {
        status: CrucibleStatus.Active,
        endAt: { gt: new Date() },
        ...(scope === 'owned' && { userId }),
      },
      select: { id: true },
    });
    crucibleIds = crucibles.map((c) => c.id);
  }
  crucibleIds = await crucibleIdsWithQueueOn(crucibleIds);
  if (!crucibleIds.length)
    return { items: [] as FlaggedEntry[], nextCursor: undefined, queueOn: false };

  const rows = await dbRead.$queryRaw<FlaggedRow[]>`
    SELECT ce.id AS "entryId", c.id AS "crucibleId", c.name AS "crucibleName",
      c."nsfwLevel" AS "crucibleNsfwLevel", c.status AS "crucibleStatus", c."endAt", ce."userId" AS "entrantId", u.username,
      i.id AS "imageId", i.url, i."nsfwLevel", ce."referenceDetail" AS detail
    FROM "CrucibleEntry" ce
    JOIN "Crucible" c ON c.id = ce."crucibleId"
    JOIN "Image" i ON i.id = ce."imageId"
    JOIN "User" u ON u.id = ce."userId"
    WHERE ce."crucibleId" = ANY(${crucibleIds}::int[])
      AND c.status = ${CrucibleStatus.Active}::"CrucibleStatus"
      AND c."endAt" > now()
      AND (${openFlagSql('flag')} OR ${openFlagSql('themeFlag')})
      AND ${visibleEntryImageSql(Prisma.sql`c."nsfwLevel"`, 0)}
      ${cursor ? Prisma.sql`AND ce.id > ${cursor}` : Prisma.empty}
    ORDER BY ce.id
    LIMIT ${limit + 1}
  `;
  const nextCursor = rows.length > limit ? rows[limit - 1].entryId : undefined;
  const page = rows.slice(0, limit);

  const viewerLevel = getEffectiveBrowsingLevel({
    isGreen,
    isLoggedIn: true,
    requested: browsingLevel,
  });
  const hiddenFor = (nsfwLevel: number) =>
    viewerLevel > 0 && !Flags.intersects(nsfwLevel, viewerLevel);
  const shown = (image: { id: number; nsfwLevel: number; url: string }): QueueImage => {
    const hidden = hiddenFor(image.nsfwLevel);
    return { id: image.id, nsfwLevel: image.nsfwLevel, url: hidden ? null : image.url, hidden };
  };

  const matchedId = (flag?: StartingImageFlag) =>
    flag?.judges?.find((judge) => judge.matchedImageId)?.matchedImageId ?? null;
  const matchedIds = [
    ...new Set(page.map((row) => matchedId(row.detail.flag)).filter((id): id is number => !!id)),
  ];
  const matchedImages = new Map(
    matchedIds.length
      ? (
          await dbRead.image.findMany({
            where: { id: { in: matchedIds } },
            select: startingImageSelect,
          })
        ).map((image) => [image.id, image])
      : []
  );

  const items: FlaggedEntry[] = [];
  for (const row of page) {
    const entrantShown = canSeeCrucibleEntryDetails({
      status: row.crucibleStatus,
      isModerator,
      isOwnEntry: row.entrantId === userId,
    });
    const base = {
      crucibleId: row.crucibleId,
      crucibleName: row.crucibleName,
      endAt: row.endAt,
      entryId: row.entryId,
      entrantId: entrantShown ? row.entrantId : null,
      entrantUsername: entrantShown ? row.username : null,
      image: shown({ id: row.imageId, nsfwLevel: row.nsfwLevel, url: row.url }),
    };
    const { flag, themeFlag } = row.detail;
    if (flag && isOpen(flag)) {
      const matched = matchedImages.get(matchedId(flag) ?? 0);
      items.push({
        ...base,
        check: 'starting-image',
        verdict: flag.verdict,
        mode: flag.mode,
        flaggedAt: flag.at,
        removing: flag.review?.state === 'removing',
        judges: (flag.judges ?? []).map(({ verdict, reason }) => ({ verdict, reason })),
        // A starting image that stopped being usable (blocked, held, re-rated out) is left out.
        startingImage:
          matched && isUsableStartingImage(matched, row.crucibleNsfwLevel) ? shown(matched) : null,
      });
    }
    if (themeFlag && isOpen(themeFlag)) {
      items.push({
        ...base,
        check: 'theme',
        verdict: themeFlag.verdict,
        mode: themeFlag.mode,
        flaggedAt: themeFlag.at,
        removing: themeFlag.review?.state === 'removing',
        theme: themeFlag.theme,
        themeScore: themeFlag.score,
        // The judge is told the entrant's name, so its summary may repeat it.
        themeSummary:
          entrantShown || !row.username || themeFlag.summary === undefined
            ? themeFlag.summary
            : withoutName(themeFlag.summary, row.username),
        startingImage: null,
      });
    }
  }
  return { items, nextCursor, queueOn: true };
}

/** Entries removed from one crucible's review queue, newest first, for moderators. */
export async function getReviewQueueRemovals(crucibleId: number) {
  const removals = await dbRead.crucibleEntryRemoval.findMany({
    where: { crucibleId },
    orderBy: { id: 'desc' },
    take: 100,
  });
  const userIds = [...new Set(removals.flatMap((r) => [r.entrantId, r.removerId]))];
  const users = new Map(
    userIds.length
      ? (
          await dbRead.user.findMany({
            where: { id: { in: userIds } },
            select: { id: true, username: true },
          })
        ).map((u) => [u.id, u.username])
      : []
  );
  return removals.map((r) => ({
    ...r,
    entrantUsername: users.get(r.entrantId) ?? null,
    removerUsername: users.get(r.removerId) ?? null,
  }));
}

const ECHO_WINDOW = 48;
export const PROMPT_ECHO_WITHHELD = 'The review summary is withheld.';

/**
 * The model's text, or a placeholder when it repeats a long stretch of one of its prompts: the
 * owner sees the review, never the operator's prompt.
 */
export function withoutPromptEcho(text: string, prompts: string[]) {
  // Must fold exactly as echoesSecret does, or a disguised echo slips past one of the two checks.
  const norm = (value: string) =>
    value
      .normalize('NFKC')
      .replace(/\p{Cf}/gu, '')
      .toLowerCase()
      .replace(/\s+/g, ' ');
  const haystack = norm(text);
  for (const prompt of prompts.map(norm))
    for (let i = 0; i + ECHO_WINDOW <= prompt.length; i += ECHO_WINDOW / 2)
      if (haystack.includes(prompt.slice(i, i + ECHO_WINDOW))) return PROMPT_ECHO_WITHHELD;
  return text;
}

/** The text, or the placeholder when it contains `name` as a whole word. */
export const withoutName = (text: string, name: string) =>
  new RegExp(`(^|[^\\p{L}\\p{N}_])${escapeRegExp(name)}($|[^\\p{L}\\p{N}_])`, 'iu').test(text)
    ? PROMPT_ECHO_WITHHELD
    : text;

const utcDate = (date = new Date()) => date.toISOString().slice(0, 10);

/** Tells each crucible's owner that check-flagged entries are waiting, at most once a UTC day. */
export function notifyOwnersOfFlags(crucibles: Map<number, { ownerId: number }>) {
  for (const [crucibleId, { ownerId }] of crucibles)
    sendCrucibleNotification({
      userId: ownerId,
      type: 'crucible-entries-flagged',
      category: NotificationCategory.Update,
      key: `crucible-flagged:${crucibleId}:${utcDate()}`,
      details: { crucibleId },
    });
}

/** Tells the owner none of their crucible's starting images can be used any more. Once per crucible. */
export const notifyOwnerNoUsableStartingImages = (crucible: { id: number; ownerId: number }) =>
  sendCrucibleNotification({
    userId: crucible.ownerId,
    type: 'crucible-no-usable-starting-images',
    category: NotificationCategory.Update,
    key: `crucible-no-usable:${crucible.id}`,
    details: { crucibleId: crucible.id },
  });

export type HandBackRow = {
  entryId: number;
  crucibleId: number;
  crucibleName: string;
  imageId: number;
};

/** A Remove claimed this long ago and still 'removing' was abandoned by a crashed process. */
const STALE_REMOVAL_MS = 15 * 60 * 1000;

/**
 * Finishes each Remove of `check` abandoned mid-way, so the entry neither stays out of reach of a
 * withdrawal nor stalls once the queue is off. It is finished, never released: its refund may already
 * have been paid (the refund is idempotent), and a release would leave that fee in the pool.
 */
async function resumeStaleRemovals(check: CrucibleReviewCheck, crucibleIds: number[]) {
  const key = FLAG_KEY[check];
  const rows = await dbRead.$queryRaw<{ entryId: number; review: FlagReview }[]>`
    SELECT id AS "entryId", "referenceDetail" -> ${key} -> 'review' AS review
    FROM "CrucibleEntry"
    WHERE "crucibleId" = ANY(${crucibleIds}::int[])
      AND "referenceDetail" -> ${key} -> 'review' ->> 'state' = 'removing'
      AND ("referenceDetail" -> ${key} -> 'review' ->> 'at')::timestamptz
        < ${new Date(Date.now() - STALE_REMOVAL_MS)}
  `;
  for (const { entryId, review } of rows) {
    if (!review.by || !review.reason) continue;
    await removeCrucibleEntryFromReviewQueue({
      entryId,
      userId: review.by,
      isOwner: review.role === 'owner',
      check,
      reasonText: review.reason,
      resuming: true,
    }).catch((error) =>
      logToAxiom({
        type: 'error',
        name: 'crucible-review-stale-removal-failed',
        entryId,
        payload: { check },
        message: error instanceof Error ? error.message : String(error),
      })
    );
  }
}

/**
 * The brake: in each running crucible whose queue reads off, every flag of `check` with no review yet
 * gets the moderator report it would have had (`report`), and is marked reported so turning the queue
 * back on does not list it again. A crucible whose flag cannot be read is skipped: an unreachable Flipt
 * must not report a whole queue.
 */
export async function handBackUnreviewedFlags<F extends StartingImageFlag | ThemeFlag>(
  check: CrucibleReviewCheck,
  report: (row: HandBackRow, flag: F) => Promise<unknown>
) {
  const key = FLAG_KEY[check];
  const crucibles = await dbRead.crucible.findMany({
    where: { status: CrucibleStatus.Active, endAt: { gt: new Date() } },
    select: { id: true },
  });
  if (!crucibles.length) return 0;
  await resumeStaleRemovals(
    check,
    crucibles.map((c) => c.id)
  );
  const rows = await dbRead.$queryRaw<(HandBackRow & { flag: F })[]>`
    SELECT ce.id AS "entryId", c.id AS "crucibleId", c.name AS "crucibleName", ce."imageId",
      ce."referenceDetail" -> ${key} AS flag
    FROM "CrucibleEntry" ce
    JOIN "Crucible" c ON c.id = ce."crucibleId"
    WHERE ce."crucibleId" = ANY(${crucibles.map((c) => c.id)}::int[])
      AND ce."imageId" IS NOT NULL
      AND ce."referenceDetail" ? ${key}
      AND NOT (ce."referenceDetail" -> ${key}) ? 'review'
    ORDER BY ce.id
  `;
  const offFor = new Map<number, boolean>();
  for (const id of new Set(rows.map((row) => row.crucibleId))) {
    const on = await readFliptBoolean(FLIPT_FEATURE_FLAGS.CRUCIBLE_CHECK_REVIEW_QUEUE, String(id));
    offFor.set(id, on === false);
  }
  let reported = 0;
  for (const { flag, ...row } of rows) {
    if (!offFor.get(row.crucibleId)) continue;
    const review: FlagReview = { decision: 'reported', at: new Date().toISOString() };
    if (!(await claimReview(row.entryId, key, review))) continue;
    try {
      await report(row, flag);
      reported++;
    } catch (error) {
      await releaseReview(row.entryId, key, { decision: 'reported' }).catch(() => undefined);
      logToAxiom({
        type: 'error',
        name: 'crucible-review-hand-back-failed',
        crucibleId: row.crucibleId,
        entryId: row.entryId,
        payload: { check },
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return reported;
}
