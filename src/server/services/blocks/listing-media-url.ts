import { getEdgeUrl, resolveEdgeUrl, videoStillEdgeOptions } from '~/client-utils/edge-url';
import { MediaType } from '~/shared/utils/prisma/enums';

/**
 * The RAW projection from an `AppListing`'s media FKs to CDN URLs — no visibility decision.
 *
 * 🔴 PUBLIC SURFACES DO NOT CALL THESE DIRECTLY. Every public render of listing media goes
 * through `listing-media-audience.ts`, which decides per image and per request whether the viewer
 * may see it and only then calls these builders. Direct callers are the author's own "My builds"
 * read and the moderator review facts, which must show what is attached; the ledger in
 * `listing-media-audience.ledger.test.ts` pins that list.
 *
 * 🔴 IT IS A MODULE RATHER THAN TWO PRIVATE HELPERS BECAUSE THERE ARE NOW TWO READS.
 * `app_listings.icon_id` / `cover_id` are integer FKs to `Image`, not URLs, so every
 * surface that shows listing media has to do the same `Image.url` → `getEdgeUrl` hop with
 * the same widths. That was written once inside `app-listing.service` (the PUBLIC store
 * projection); the AUTHOR-facing `listMine` read needs it too, and a second copy would be
 * two places to change a width and two places to get the null handling wrong.
 *
 * Both widths are the store's, deliberately: an author looking at their own row must see
 * the same asset the store will render, at the same resolution class.
 */

/** Icon render width. Icons are square chips; 256 covers a 2× 128 px slot. */
export const LISTING_ICON_WIDTH = 256;
/** Cover render width. Covers are the wide card/hero image. */
export const LISTING_COVER_WIDTH = 1200;
/** Gallery screenshot render width — the same class as the cover, which it can stand in for. */
export const LISTING_SCREENSHOT_WIDTH = 1200;

/**
 * The one CDN URL builder for a listing's icon, cover and screenshots.
 *
 * 🔴 `optimized: true` IS LOAD-BEARING. Without it the image CDN serves JPEG, which has no alpha
 * channel, so every transparent pixel of an uploaded PNG icon is flattened to BLACK and the icon
 * renders on a black square instead of the card behind it. With it the CDN serves WebP, which
 * keeps alpha.
 *
 * 🔴 `anim: false` IS LOAD-BEARING TOO. With `optimized` alone the CDN serves ANIMATED WebP for an
 * animated source, so a listing icon or cover would play. `getEdgeUrl` emits `anim=false`, and the
 * CDN then serves a single-frame WebP that still keeps alpha.
 *
 * The listing's social image (`listingSocialImage`) deliberately does NOT use this: link-preview
 * scrapers are not all WebP-capable, so the `og:image` stays JPEG.
 */
export function listingMediaEdgeUrl(url: string, width: number): string {
  return getEdgeUrl(url, { width, anim: false, optimized: true });
}

/**
 * A COVER may be a video (`Image.type === 'video'`, an MP4/WebM loop); icons and screenshots never
 * are. The cover's `type` is REQUIRED by every cover builder below rather than defaulted, so a
 * caller cannot select a cover row without it and silently hand a video key to the image builder.
 */
export type ListingCoverMedia = { url: string | null; type: MediaType | string };

const isVideoCover = (cover: ListingCoverMedia) => cover.type === MediaType.video;

/**
 * A still frame of a video, as a CDN image (`videoStillEdgeOptions` — the site's one recipe for a
 * video poster). Every surface that is handed a cover URL without knowing it may be a video (the
 * store card's `<img>`, the registry feed, the impersonation check, a link preview) gets THIS for
 * a video cover, so none of them can start playing it or break on it.
 */
export function listingVideoStillEdgeUrl(url: string, width: number): string {
  return resolveEdgeUrl(url, { ...videoStillEdgeOptions, width }).url;
}

/**
 * The playable CDN rendition of a video cover: what `EdgeMedia` requests for a `video` at `width`
 * (`resolveEdgeUrl` is the site's one resolver for that), so the store asks the CDN for the same
 * transcode every other video on the site uses.
 */
export function listingVideoEdgeUrl(url: string, width: number): string {
  return resolveEdgeUrl(url, { type: MediaType.video, width }).url;
}

/** Build a CDN icon URL from an icon `Image` row (or null/absent). */
export function listingIconUrl(icon: { url: string | null } | null | undefined): string | null {
  return icon?.url ? listingMediaEdgeUrl(icon.url, LISTING_ICON_WIDTH) : null;
}

/**
 * Cover URL = the cover `Image`, else `fallbackUrl`, else null.
 *
 * 🔴 `fallbackUrl` IS A PARAMETER RATHER THAN A BUILT-IN SCREENSHOT LOOKUP, and the two
 * callers pass different things ON PURPOSE:
 *
 *   - the PUBLIC store projection passes the first screenshot's URL, because a shopper
 *     should see *something* rather than a grey box;
 *   - the AUTHOR's own "My builds" read passes `null`, because a missing cover is exactly
 *     the fact its owner needs to see. Substituting a screenshot there would hide an
 *     incomplete listing from the only person who can complete it — and the advisory
 *     `computeListingProblems` warning already tells them the cover is missing, so the
 *     table and the warning would contradict each other.
 */
export function listingCoverUrl(
  cover: ListingCoverMedia | null | undefined,
  fallbackUrl: string | null
): string | null {
  if (!cover?.url) return fallbackUrl;
  // 🔴 A STILL for a video cover: this URL is rendered as an <img> and fed to consumers that
  // cannot play anything. The playable rendition is {@link listingCoverVideoUrl}, separately.
  return isVideoCover(cover)
    ? listingVideoStillEdgeUrl(cover.url, LISTING_COVER_WIDTH)
    : listingMediaEdgeUrl(cover.url, LISTING_COVER_WIDTH);
}

/**
 * The playable rendition of a VIDEO cover, or `null` for an image cover / none. Always paired
 * with {@link listingCoverUrl} for the same row, which is then the video's poster; a surface that
 * shows motion branches on this being non-null. No fallback: a screenshot never plays.
 */
export function listingCoverVideoUrl(cover: ListingCoverMedia | null | undefined): string | null {
  return cover?.url && isVideoCover(cover)
    ? listingVideoEdgeUrl(cover.url, LISTING_COVER_WIDTH)
    : null;
}
