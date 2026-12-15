import { dbRead } from '~/server/db/client';
import { listingIconUrl } from '~/server/services/blocks/listing-media-url';
import {
  appDisplayName,
  appLiveStatus,
  type AppDisplayMeta,
  type AppLiveStatus,
} from '~/shared/utils/app-display';

/**
 * The `app_blocks` columns an app's dashboard name, icon and live/draft badge are derived from —
 * nested selects, so a list of apps costs ONE query. Shared by `getAppDisplayMeta` and
 * `blocks.getMyApps` so the two surfaces cannot drift apart.
 */
export const APP_DISPLAY_SELECT = {
  blockId: true,
  status: true,
  app: { select: { name: true } },
  appListing: { select: { name: true, status: true, icon: { select: { url: true } } } },
} as const;

/** A row read with {@link APP_DISPLAY_SELECT}. Nullable throughout: a test fake may omit fields. */
export type AppDisplayRow = {
  blockId?: string | null;
  status?: string | null;
  app?: { name: string | null } | null;
  appListing?: { name: string; status: string; icon: { url: string | null } | null } | null;
};

/** The one mapping from an {@link AppDisplayRow} to what a dashboard card shows. */
export function toAppDisplay(
  appBlockId: string,
  row: AppDisplayRow | undefined
): { name: string; iconUrl: string | null; status: AppLiveStatus } {
  const input = {
    appBlockId,
    listingName: row?.appListing?.name ?? null,
    listingStatus: row?.appListing?.status ?? null,
    appName: row?.app?.name ?? null,
    blockId: row?.blockId ?? null,
    blockStatus: row?.status ?? null,
  };
  return {
    name: appDisplayName(input),
    iconUrl: listingIconUrl(row?.appListing?.icon ?? null),
    status: appLiveStatus(input),
  };
}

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
 * fields the caller's `/apps/mine` already shows them. The icon is the raw author view (no
 * audience gate), ledgered as `raw: author` in `listing-media-audience.ledger.test.ts`: it is
 * only ever read for the caller's owned or seated apps.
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
        select: { id: true, ...APP_DISPLAY_SELECT },
      })
    : [];
  const byId = new Map(rows.map((r) => [r.id, r] as const));
  return ids.map((id): AppDisplayMeta => {
    if (!currentAppIds.has(id)) return { appBlockId: id, transferred: true };
    return { appBlockId: id, ...toAppDisplay(id, byId.get(id)) };
  });
}
