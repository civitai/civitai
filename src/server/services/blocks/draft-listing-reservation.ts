import type { Prisma, PrismaClient } from '@prisma/client';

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
 *    Assistant makes no more past it.
 *  - {@link DRAFT_LISTING_EXPIRY_DAYS}: a request-less draft not changed for this long is EXPIRED,
 *    and another user who needs its slug (App Assistant making their draft, or their submit)
 *    supersedes it: it is deleted, then theirs is made. Never the caller's own draft, never a
 *    draft whose slug has a pending or approved publish request, never any other listing.
 *
 * "Request-less" means no PENDING or APPROVED `AppBlockPublishRequest` for the slug by the draft's
 * owner: a draft never sent, or one whose submissions were all withdrawn or rejected.
 */
export const DRAFT_LISTING_LIMIT = 5;
export const DRAFT_LISTING_EXPIRY_DAYS = 14;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Request statuses that keep a draft's slug for good: one waits for review, or went live. */
const HOLDING_REQUEST_STATUSES = ['pending', 'approved'];

/** The moment before which an unchanged request-less draft is expired. */
export function draftExpiryCutoff(now: Date = new Date()): Date {
  return new Date(now.getTime() - DRAFT_LISTING_EXPIRY_DAYS * DAY_MS);
}

/** A pre-approval on-site draft: the only listing shape this module ever reads or deletes. */
const preApprovalDraft = {
  kind: 'onsite',
  status: 'draft',
  appBlockId: null,
  revisionOfId: null,
} satisfies Prisma.AppListingWhereInput;

type Db = Pick<PrismaClient, 'appListing' | 'appBlockPublishRequest'>;

/** What refuses a store slug to a user, in words a developer can act on (submit and App Assistant). */
export const slugTakenMessage = (slug: string) =>
  `store slug "${slug}" is already taken by another store listing; choose a different blockId`;

/**
 * Whether `userId` may put a draft on `slug` now. When an EXPIRED request-less draft of another
 * user holds it, that draft is deleted first (its status, owner, link and age re-checked in the
 * delete itself) and the slug is `free`.
 *
 *  - `free`: no listing holds the slug (or an expired one was just superseded);
 *  - `own`: the caller's own pre-approval draft holds it (reuse it);
 *  - `taken`: anything else holds it: a live draft of another user, one with a pending or
 *    approved request, any other listing, or another user's pending first submission.
 */
export async function claimDraftSlug(
  db: { read: Db; write: Pick<Db, 'appListing'> },
  {
    slug,
    userId,
    now = new Date(),
    pendingChecked = false,
  }: {
    slug: string;
    userId: number;
    now?: Date;
    /** The caller already refused another user's pending submission of `slug` (`submitVersion`). */
    pendingChecked?: boolean;
  }
): Promise<'free' | 'own' | 'taken'> {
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
  if (!isDraft) return 'taken';
  if (holder.userId === userId) return 'own';
  const cutoff = draftExpiryCutoff(now);
  if (!(holder.updatedAt < cutoff)) return 'taken';
  const holding = await db.read.appBlockPublishRequest.findFirst({
    where: { slug, submittedByUserId: holder.userId, status: { in: HOLDING_REQUEST_STATUSES } },
    select: { id: true },
  });
  if (holding) return 'taken';
  const deleted = await db.write.appListing.deleteMany({
    where: { ...preApprovalDraft, id: holder.id, userId: holder.userId, updatedAt: { lt: cutoff } },
  });
  return deleted.count > 0 ? 'free' : 'taken';
}

/**
 * How many LIVE request-less drafts `userId` holds (changed within the expiry window): what
 * {@link DRAFT_LISTING_LIMIT} counts. An expired draft no longer counts; another user may take
 * its slug.
 */
export async function liveRequestlessDraftCount(
  db: Db,
  { userId, now = new Date() }: { userId: number; now?: Date }
): Promise<number> {
  const drafts = await db.appListing.findMany({
    where: { ...preApprovalDraft, userId, updatedAt: { gte: draftExpiryCutoff(now) } },
    select: { slug: true },
  });
  if (!drafts.length) return 0;
  const held = await db.appBlockPublishRequest.findMany({
    where: {
      slug: { in: drafts.map((d) => d.slug) },
      submittedByUserId: userId,
      status: { in: HOLDING_REQUEST_STATUSES },
    },
    select: { slug: true },
  });
  const heldSlugs = new Set(held.map((r) => r.slug));
  return drafts.filter((d) => !heldSlugs.has(d.slug)).length;
}
