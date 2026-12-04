/**
 * What App Assistant's listing media tools (`listing-media.ts`) read about the open app's store
 * listing, from the listing editor's own read (`getMyListingForApp`'s `assets`). Its own module so
 * the listing read (`cover.ts`'s `readCoverListing`) and the tools share it without an import cycle.
 */
export interface ListingMedia {
  icon: boolean;
  coverImageId: number | null;
  /** The cover's (or a video cover's still) CDN URL, when it has one. */
  coverUrl: string | null;
  screenshots: number;
}

/** The listing's media from the editor read's `assets`; null when it gave none. */
export function listingMediaOf(assets: unknown): ListingMedia | null {
  const a = assets as {
    icon?: { imageId?: unknown } | null;
    cover?: { imageId?: unknown; url?: unknown } | null;
    screenshots?: unknown;
  } | null;
  if (!a || typeof a !== 'object' || !Array.isArray(a.screenshots)) return null;
  const coverId = a.cover?.imageId;
  const coverUrl = a.cover?.url;
  return {
    icon: typeof a.icon?.imageId === 'number',
    coverImageId: typeof coverId === 'number' ? coverId : null,
    coverUrl:
      typeof coverId === 'number' && typeof coverUrl === 'string' && /^https:\/\//.test(coverUrl)
        ? coverUrl
        : null,
    screenshots: a.screenshots.length,
  };
}

/** A `ListingMedia` as it came back over the wire (the runner's listing read), checked; else null. */
export function listingMediaFrom(value: unknown): ListingMedia | null {
  const m = value as Partial<Record<keyof ListingMedia, unknown>> | null;
  if (!m || typeof m !== 'object' || typeof m.icon !== 'boolean') return null;
  if (!Number.isSafeInteger(m.screenshots) || (m.screenshots as number) < 0) return null;
  const coverImageId = Number.isSafeInteger(m.coverImageId) ? (m.coverImageId as number) : null;
  if (m.coverImageId !== null && coverImageId === null) return null;
  const coverUrl =
    coverImageId !== null && typeof m.coverUrl === 'string' && /^https:\/\//.test(m.coverUrl)
      ? m.coverUrl
      : null;
  return { icon: m.icon, coverImageId, coverUrl, screenshots: m.screenshots as number };
}
