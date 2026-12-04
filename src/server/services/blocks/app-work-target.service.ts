/**
 * App Blocks — "WORK ON THIS APP": which version of an app its team opens in App Assistant.
 *
 * The owner and the accepted editors of an on-site app (the people who can already submit a
 * version, `mayShipAppVersion`) get a "Work on this app" button. It loads the NEWEST version the
 * team submitted: the pending one when a team member submitted it, otherwise the latest approved
 * build. It is the team's own code either way, which is why the rule is wider than a fork's
 * (approved only, for other people's apps).
 *
 * 🔴 ANYONE OUTSIDE THE TEAM GETS `null`, the same answer as a missing listing: no version, and
 * no sign that a pending version exists. Moderators are not on the team by being moderators
 * (no bypass, as `assertAppEditAccess`). An off-site listing, or an app with nothing the team
 * may load, is `null` too.
 *
 * Read-only: nothing here writes a row or a key.
 */

import type { dbRead } from '~/server/db/client';
import { resolveListingAccess } from '~/server/services/blocks/app-access.service';
import { latestApprovedRequest } from '~/server/services/blocks/latest-approved-build';
import { shipsNoPlatformUpdates } from '~/shared/utils/publish-request-on-behalf';

/** What the button opens, and the line shown with it. */
export type AppWorkNotice =
  /** The pending version is a team member's other than the viewer; their submit waits on it. */
  | { kind: 'in-review-by-teammate'; submitterUsername: string | null }
  /** A Civitai platform update is pending; the live version is loaded instead. */
  | { kind: 'civitai-update-in-review' }
  /** A version by someone no longer on the team is pending; the live version is loaded. */
  | { kind: 'other-version-in-review' }
  /** The team's newest submit was rejected or withdrawn; the live version is loaded. */
  | { kind: 'latest-not-approved'; version: string; status: 'rejected' | 'withdrawn' };

export type AppWorkTarget = {
  /** The (parent) listing the team's seats live on. */
  listingId: string;
  /** The app's slug: its blockId, and the App Assistant workspace name. */
  slug: string;
  appName: string;
  /** The publish request whose bytes are loaded. */
  publishRequestId: string;
  version: string;
  state: 'in-review' | 'live';
  notice: AppWorkNotice | null;
};

type WorkDb = Pick<
  typeof dbRead,
  'appListing' | 'appBlock' | 'appBlockPublishRequest' | 'appCollaborator' | 'user'
>;

/** The listing "Work on this app" was pressed on: by id (an entry point) or slug (`?work=`). */
export type WorkListingRef = { listingId: string } | { slug: string };

/**
 * The version `userId` would open with "Work on this app" on the listing, or `null` (see the
 * module header). Never throws for a missing or foreign listing.
 */
export async function resolveWorkTarget(
  db: WorkDb,
  args: WorkListingRef & { userId: number }
): Promise<AppWorkTarget | null> {
  const accessDb = db as typeof dbRead;
  const listingId =
    'listingId' in args
      ? args.listingId
      : (
          await db.appListing.findFirst({
            where: { slug: args.slug, revisionOfId: null },
            select: { id: true },
          })
        )?.id;
  if (!listingId) return null;
  const access = await resolveListingAccess(listingId, args.userId, accessDb);
  if (!access?.role || access.kind !== 'onsite') return null;

  const listing = await db.appListing.findUnique({
    where: { id: access.seatListingId },
    select: { name: true },
  });
  const block = access.appBlockId
    ? await db.appBlock.findUnique({
        where: { id: access.appBlockId },
        select: { blockId: true },
      })
    : null;
  if (access.appBlockId && !block) return null;
  const slug = block?.blockId ?? access.slug;

  // At most one pending request per slug (a partial unique index).
  const pending = await db.appBlockPublishRequest.findFirst({
    where: { slug, status: 'pending' },
    orderBy: { submittedAt: 'desc' },
    select: {
      id: true,
      version: true,
      submittedAt: true,
      submittedByUserId: true,
      fileSummary: true,
      submittedBy: { select: { username: true } },
    },
  });
  const pendingIsStaff = !!pending && shipsNoPlatformUpdates(pending.fileSummary);
  const base = { listingId: access.seatListingId, slug, appName: listing?.name ?? slug };

  if (!access.appBlockId) {
    // A first version still in review: no app exists yet, so the only person on its "team" is
    // whoever submitted it.
    if (!pending || pendingIsStaff || pending.submittedByUserId !== args.userId) return null;
    return {
      ...base,
      publishRequestId: pending.id,
      version: pending.version,
      state: 'in-review',
      notice: null,
    };
  }

  const pendingByTeam =
    !!pending &&
    !pendingIsStaff &&
    (pending.submittedByUserId === args.userId ||
      !!(await resolveListingAccess(access.seatListingId, pending.submittedByUserId, accessDb))
        ?.role);
  if (pending && pendingByTeam) {
    return {
      ...base,
      publishRequestId: pending.id,
      version: pending.version,
      state: 'in-review',
      notice:
        pending.submittedByUserId === args.userId
          ? null
          : {
              kind: 'in-review-by-teammate',
              submitterUsername: pending.submittedBy?.username ?? null,
            },
    };
  }

  const approved = await latestApprovedRequest(access.appBlockId, db);
  if (!approved) return null;
  let notice: AppWorkNotice | null = null;
  if (pending) {
    notice = pendingIsStaff
      ? { kind: 'civitai-update-in-review' }
      : { kind: 'other-version-in-review' };
  } else {
    // The team's newest submit, when it was turned down after the live version was submitted.
    const newer = await db.appBlockPublishRequest.findMany({
      where: {
        slug,
        status: { in: ['rejected', 'withdrawn'] },
        submittedAt: { gt: approved.submittedAt },
      },
      orderBy: { submittedAt: 'desc' },
      take: 5,
      select: { version: true, status: true, fileSummary: true },
    });
    const latest = newer.find((r) => !shipsNoPlatformUpdates(r.fileSummary));
    if (latest) {
      notice = {
        kind: 'latest-not-approved',
        version: latest.version,
        status: latest.status === 'withdrawn' ? 'withdrawn' : 'rejected',
      };
    }
  }
  return {
    ...base,
    publishRequestId: approved.id,
    version: approved.version,
    state: 'live',
    notice,
  };
}
