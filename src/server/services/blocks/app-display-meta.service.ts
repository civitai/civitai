import { dbRead } from '~/server/db/client';
import { listingIconUrl } from '~/server/services/blocks/listing-media-url';
import { appDisplayName, appLiveStatus, type AppDisplayMeta } from '~/shared/utils/app-display';

/**
 * Name, icon and live/draft badge for a set of app blocks, in ONE query — the revenue
 * dashboard's per-app cards used to print the raw `appBlockId` because the payload carried
 * nothing else.
 *
 * 🔴 TWO INPUTS, AND THE SECOND IS THE ACCESS RULE. `appBlockIds` are the apps the caller's
 * own owner-scoped earnings rows mention; `currentAppIds` are the apps the caller owns or holds
 * an accepted seat on TODAY (`getMyAppRoles`). Earnings rows snapshot the owner at accrual, so
 * an app the caller transferred away still appears in the first set but not the second. For
 * such an app this returns `{ transferred: true }` and does not even query it: its current
 * listing — name, icon, status, possibly an unpublished draft — belongs to the new owner.
 * `currentAppIds` is required so no caller can forget the rule.
 *
 * Only the name, the icon URL and the status are read for the caller's own apps — the same
 * fields the caller's `/apps/mine` already shows them.
 *
 * Ids with no `app_blocks` row (cannot happen through the FK, but cheap to survive) still
 * come back, named by their id, so a card is never dropped.
 */
export async function getAppDisplayMeta(
  appBlockIds: string[],
  { currentAppIds }: { currentAppIds: ReadonlySet<string> }
): Promise<AppDisplayMeta[]> {
  const ids = [...new Set(appBlockIds)];
  const mine = ids.filter((id) => currentAppIds.has(id));
  const rows = mine.length
    ? await dbRead.appBlock.findMany({
        where: { id: { in: mine } },
        select: {
          id: true,
          blockId: true,
          status: true,
          app: { select: { name: true } },
          appListing: { select: { name: true, status: true, icon: { select: { url: true } } } },
        },
      })
    : [];
  const byId = new Map(rows.map((r) => [r.id, r] as const));
  return ids.map((id): AppDisplayMeta => {
    if (!currentAppIds.has(id)) return { appBlockId: id, transferred: true };
    const r = byId.get(id);
    const input = {
      appBlockId: id,
      listingName: r?.appListing?.name ?? null,
      listingStatus: r?.appListing?.status ?? null,
      appName: r?.app?.name ?? null,
      blockId: r?.blockId ?? null,
      blockStatus: r?.status ?? null,
    };
    return {
      appBlockId: id,
      name: appDisplayName(input),
      iconUrl: listingIconUrl(r?.appListing?.icon ?? null),
      status: appLiveStatus(input),
    };
  });
}
