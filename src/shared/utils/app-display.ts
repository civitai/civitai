/**
 * How an app is NAMED and BADGED on the author dashboards (revenue cards, the analytics
 * picker). One rule, one place: the revenue payload and `getMyApps` both resolve through
 * here, so the two surfaces cannot disagree about what an app is called or whether it is
 * live.
 *
 * Client-safe on purpose (no server imports): the server builds the payload with it and
 * the browser tests pin it directly.
 */
import { appDisplayName } from '~/shared/utils/app-display-name';

/** The badge an author sees. `unlisted` is a listing that was live and has been taken down. */
export type AppLiveStatus = 'live' | 'draft' | 'unlisted';

export type AppDisplayInput = {
  appBlockId: string;
  /** `app_listings.name` — the store name the author typed. */
  listingName?: string | null;
  /** `app_listings.status` — `draft|pending|approved|rejected|removed`. */
  listingStatus?: string | null;
  /** The block's manifest; its `name` is judged by `appDisplayName` (app-display-name.ts). */
  manifest?: unknown;
  /** The OAuth client's name. */
  appName?: string | null;
  /** The manifest block id — a slug, better than the opaque row id. */
  blockId?: string | null;
  /** `app_blocks.status` — used only when the app has no listing row. */
  blockStatus?: string | null;
};

/**
 * The dashboard display name: the listing's store name, then the manifest name (judged by the
 * shared `appDisplayName` rule), then the OAuth client's name, then the block slug. The row id
 * is the last resort.
 */
export function dashboardAppName(input: AppDisplayInput): string {
  const pick = (v: string | null | undefined) => (v && v.trim() ? v.trim() : null);
  const manifestName = appDisplayName(input.manifest, '') || null;
  return (
    pick(input.listingName) ??
    manifestName ??
    pick(input.appName) ??
    pick(input.blockId) ??
    input.appBlockId
  );
}

/**
 * Live = a reviewer approved it. The LISTING decides when there is one (it is what the
 * store shows); an app with no listing falls back to its block's review status.
 */
export function appLiveStatus(input: AppDisplayInput): AppLiveStatus {
  const status = input.listingStatus ?? input.blockStatus ?? null;
  if (status === 'approved') return 'live';
  if (input.listingStatus === 'removed') return 'unlisted';
  return 'draft';
}

/** What a dashboard card needs to show an app instead of its id. */
export type AppDisplayMeta =
  | {
      appBlockId: string;
      name: string;
      iconUrl: string | null;
      status: AppLiveStatus;
      transferred?: never;
    }
  /**
   * An app the caller has earnings from but no longer owns or holds a seat on — they
   * transferred it away. 🔴 DELIBERATELY EMPTY: its current listing (name, icon, status) is
   * the NEW owner's, possibly an unpublished draft, and is none of the old owner's business.
   * The card renders "Transferred app" with the caller's own figures and no link.
   */
  | { appBlockId: string; transferred: true };
