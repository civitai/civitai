import { dbRead } from '~/server/db/client';
import { listingIconUrl } from '~/server/services/blocks/listing-media-url';
import {
  appDisplayName,
  appLiveStatus,
  type AppDisplayMeta,
} from '~/shared/utils/app-display';

/**
 * Name, icon and live/draft badge for a set of app blocks, in ONE query — the revenue
 * dashboard's per-app cards used to print the raw `appBlockId` because the payload carried
 * nothing else.
 *
 * 🔴 CALLED ONLY WITH IDS THE CALLER ALREADY HAS EARNINGS ROWS FOR. It applies no access
 * check of its own: `getMyRevenue` passes the app ids that appear in the caller's own
 * owner-scoped fee and sales aggregates, so every id here is one the caller was already
 * shown (as a raw id) before this existed. Do not call it with ids taken from input.
 *
 * The listing's name and icon are the store's public face for an approved app; for an app
 * the caller once owned and transferred away it is the CURRENT owner's listing, which is
 * why it carries only the name, the icon URL and the status — never any other column.
 *
 * Ids with no `app_blocks` row (cannot happen through the FK, but cheap to survive) still
 * come back, named by their id, so a card is never dropped.
 */
export async function getAppDisplayMeta(appBlockIds: string[]): Promise<AppDisplayMeta[]> {
  const ids = [...new Set(appBlockIds)];
  if (ids.length === 0) return [];
  const rows = await dbRead.appBlock.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      blockId: true,
      status: true,
      app: { select: { name: true } },
      appListing: { select: { name: true, status: true, icon: { select: { url: true } } } },
    },
  });
  const byId = new Map(rows.map((r) => [r.id, r] as const));
  return ids.map((id) => {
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
