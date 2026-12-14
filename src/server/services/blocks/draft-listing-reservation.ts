import { Prisma, type PrismaClient } from '@prisma/client';

/**
 * How long a pre-approval DRAFT store listing may hold its slug, and how many one user may hold.
 *
 * A first-version on-site app's draft listing (kind `onsite`, status `draft`, no backing AppBlock)
 * reserves `AppListing.slug`, which is unique across the whole store, while App Assistant app keys
 * are unique only per user. App Assistant makes the draft BEFORE the app is submitted, and a
 * withdrawn first submission keeps it, so a draft nobody submits could otherwise hold a name
 * forever and block another user's app of the same name. Two bounds, with no job of their own:
 *
 *  - {@link DRAFT_LISTING_LIMIT}: a user holds at most this many LIVE request-less drafts; App
 *    Assistant makes no more past it (a submit still mints its own).
 *  - {@link DRAFT_LISTING_EXPIRY_DAYS}: a request-less draft with no ACTIVITY for this long is
 *    EXPIRED, and another user who needs its slug (App Assistant making their draft, or their
 *    submit) supersedes it: it is deleted, then theirs is made. Never the caller's own draft,
 *    never a draft whose owner has a pending or approved request for the slug, never any other
 *    listing.
 *
 * "Request-less" means no PENDING or APPROVED `AppBlockPublishRequest` for the slug by the draft's
 * owner: a draft never sent, or one whose submissions were all withdrawn or rejected.
 *
 * ACTIVITY is the LATEST of:
 *  - the draft's own `updatedAt`: its text, icon or cover changed, its owner's App Assistant read
 *    it (`readAssistantListing` touches it, at most once a day), or its app was withdrawn (a
 *    withdraw records no time on its request, so `withdrawRequest` touches it);
 *  - its newest screenshot row's `updatedAt` (a screenshot added, re-captioned or re-ordered; a
 *    removal leaves no row, so it is not counted);
 *  - its owner's newest request for the slug: submitted (`submittedAt`) or decided (`reviewedAt`).
 * Time a draft spent waiting for review is never counted against it.
 */
export const DRAFT_LISTING_LIMIT = 5;
export const DRAFT_LISTING_EXPIRY_DAYS = 14;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Request statuses that keep a draft's slug for good: one waits for review, or went live. */
const HOLDING_REQUEST_STATUSES = ['pending', 'approved'];

/** The moment before which a request-less draft with no activity is expired. */
export function draftExpiryCutoff(now: Date = new Date()): Date {
  return new Date(now.getTime() - DRAFT_LISTING_EXPIRY_DAYS * DAY_MS);
}

type ReadDb = Pick<PrismaClient, 'appListing' | 'appBlockPublishRequest' | 'appListingScreenshot'>;
type WriteDb = Pick<PrismaClient, '$executeRaw'>;

/** What refuses a store slug to a user, in words a developer can act on (submit and App Assistant). */
export const slugTakenMessage = (slug: string) =>
  `store slug "${slug}" is already taken by another store listing; choose a different blockId`;

/**
 * Deletes draft `id` only if, in the same statement, it is still `userId`'s pre-approval on-site
 * draft with no activity since `cutoff` and no pending or approved request of theirs for its slug.
 * The read before it may come from a lagging replica: this WHERE is what keeps a draft whose owner
 * has just submitted, or was just reviewed, from being deleted. Returns the rows deleted (0 or 1).
 */
export function deleteExpiredDraft(
  db: WriteDb,
  { id, userId, cutoff }: { id: string; userId: number; cutoff: Date }
): Promise<number> {
  return db.$executeRaw(Prisma.sql`
    DELETE FROM "app_listings" l
    WHERE l."id" = ${id}
      AND l."user_id" = ${userId}
      AND l."kind" = 'onsite'
      AND l."status" = 'draft'
      AND l."app_block_id" IS NULL
      AND l."revision_of_id" IS NULL
      AND l."updated_at" < ${cutoff}
      AND NOT EXISTS (
        SELECT 1 FROM "app_block_publish_requests" r
        WHERE r."slug" = l."slug"
          AND r."submitted_by_user_id" = l."user_id"
          AND (
            r."status" IN (${Prisma.join(HOLDING_REQUEST_STATUSES)})
            OR r."submitted_at" >= ${cutoff}
            OR r."reviewed_at" >= ${cutoff}
          )
      )
      AND NOT EXISTS (
        SELECT 1 FROM "app_listing_screenshots" s
        WHERE s."app_listing_id" = l."id" AND s."updated_at" >= ${cutoff}
      )`);
}

/** Whether `userId` has a request for `slug` that holds it, or was submitted or decided since `cutoff`. */
async function ownerHoldsSlug(
  db: ReadDb,
  { slug, userId, cutoff }: { slug: string; userId: number; cutoff: Date }
): Promise<boolean> {
  const request = await db.appBlockPublishRequest.findFirst({
    where: {
      slug,
      submittedByUserId: userId,
      OR: [
        { status: { in: HOLDING_REQUEST_STATUSES } },
        { submittedAt: { gte: cutoff } },
        { reviewedAt: { gte: cutoff } },
      ],
    },
    select: { id: true },
  });
  return !!request;
}

/** How often an owner's own read of their draft counts as activity: a timestamp write at most this often. */
export const DRAFT_READ_TOUCH_HOURS = 24;

/**
 * The owner's App Assistant read their own pre-approval draft: that is ongoing work, so it counts
 * as activity. Writes ONLY `updatedAt`, never text, and at most once per {@link
 * DRAFT_READ_TOUCH_HOURS} (the WHERE skips a draft touched since). Returns whether it wrote.
 */
export async function touchDraftOnOwnerRead(
  db: Pick<PrismaClient, 'appListing'>,
  { id, userId, now = new Date() }: { id: string; userId: number; now?: Date }
): Promise<boolean> {
  const since = new Date(now.getTime() - DRAFT_READ_TOUCH_HOURS * 60 * 60 * 1000);
  const { count } = await db.appListing.updateMany({
    where: {
      id,
      userId,
      kind: 'onsite',
      status: 'draft',
      appBlockId: null,
      revisionOfId: null,
      updatedAt: { lt: since },
    },
    data: { updatedAt: now },
  });
  return count > 0;
}

/** Which of `listingIds` had a screenshot added or changed since `cutoff`. */
async function screenshotsChangedSince(
  db: ReadDb,
  { listingIds, cutoff }: { listingIds: string[]; cutoff: Date }
): Promise<Set<string>> {
  const shots = await db.appListingScreenshot.findMany({
    where: { appListingId: { in: listingIds }, updatedAt: { gte: cutoff } },
    select: { appListingId: true },
  });
  return new Set(shots.map((s) => s.appListingId));
}

/**
 * Whether `userId` may put a draft on `slug` now. When an EXPIRED request-less draft of another
 * user holds it, that draft is deleted first ({@link deleteExpiredDraft}) and the slug is `free`;
 * with `dryRun`, nothing is deleted and such a slug reads `free` (a fail-fast check before the
 * caller's own refusals, which claims for real only once they all passed).
 *
 *  - `free`: no listing holds the slug (or an expired one was, or with `dryRun` may be, superseded);
 *  - `own`: the caller's own pre-approval draft holds it (reuse it);
 *  - `own_listing`: another listing of the caller's holds it (an off-site one, say);
 *  - `taken`: anything else holds it: a live draft of another user, one whose owner has a pending
 *    or approved request, another user's listing, or another user's pending first submission.
 */
export async function claimDraftSlug(
  db: { read: ReadDb; write: WriteDb },
  {
    slug,
    userId,
    now = new Date(),
    pendingChecked = false,
    dryRun = false,
  }: {
    slug: string;
    userId: number;
    now?: Date;
    /** The caller already refused another user's pending submission of `slug` (`submitVersion`). */
    pendingChecked?: boolean;
    dryRun?: boolean;
  }
): Promise<'free' | 'own' | 'own_listing' | 'taken'> {
  // Another user's FIRST submission waiting for review holds the name even before its draft exists.
  if (!pendingChecked) {
    const foreignPending = await db.read.appBlockPublishRequest.findFirst({
      where: { slug, status: 'pending', submittedByUserId: { not: userId } },
      select: { id: true },
    });
    if (foreignPending) return 'taken';
  }
  const holder = await db.read.appListing.findFirst({
    where: { slug },
    select: {
      id: true,
      kind: true,
      status: true,
      appBlockId: true,
      revisionOfId: true,
      userId: true,
      updatedAt: true,
    },
  });
  if (!holder) return 'free';
  const isDraft =
    holder.kind === 'onsite' &&
    holder.status === 'draft' &&
    holder.appBlockId == null &&
    holder.revisionOfId == null;
  if (holder.userId === userId) return isDraft ? 'own' : 'own_listing';
  if (!isDraft) return 'taken';
  const cutoff = draftExpiryCutoff(now);
  if (!(holder.updatedAt < cutoff)) return 'taken';
  if (await ownerHoldsSlug(db.read, { slug, userId: holder.userId, cutoff })) return 'taken';
  if (
    await screenshotsChangedSince(db.read, { listingIds: [holder.id], cutoff }).then((s) => s.size)
  )
    return 'taken';
  if (dryRun) return 'free';
  const deleted = await deleteExpiredDraft(db.write, {
    id: holder.id,
    userId: holder.userId,
    cutoff,
  });
  return deleted > 0 ? 'free' : 'taken';
}

/**
 * How many LIVE request-less drafts `userId` holds (activity within the expiry window, no pending
 * or approved request): what {@link DRAFT_LISTING_LIMIT} counts. An expired draft no longer counts;
 * another user may take its slug.
 */
export async function liveRequestlessDraftCount(
  db: ReadDb,
  { userId, now = new Date() }: { userId: number; now?: Date }
): Promise<number> {
  const cutoff = draftExpiryCutoff(now);
  const drafts = await db.appListing.findMany({
    where: { kind: 'onsite', status: 'draft', appBlockId: null, revisionOfId: null, userId },
    select: { id: true, slug: true, updatedAt: true },
  });
  if (!drafts.length) return 0;
  const shotsActive = await screenshotsChangedSince(db, {
    listingIds: drafts.map((d) => d.id),
    cutoff,
  });
  const requests = await db.appBlockPublishRequest.findMany({
    where: { slug: { in: drafts.map((d) => d.slug) }, submittedByUserId: userId },
    select: { slug: true, status: true, submittedAt: true, reviewedAt: true },
  });
  return drafts.filter((d) => {
    const mine = requests.filter((r) => r.slug === d.slug);
    if (mine.some((r) => HOLDING_REQUEST_STATUSES.includes(r.status))) return false;
    if (shotsActive.has(d.id)) return true;
    const latest = Math.max(
      d.updatedAt.getTime(),
      ...mine.map((r) => Math.max(r.submittedAt.getTime(), r.reviewedAt?.getTime() ?? 0))
    );
    return latest >= cutoff.getTime();
  }).length;
}
