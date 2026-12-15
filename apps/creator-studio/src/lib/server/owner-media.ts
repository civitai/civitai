/**
 * The block reasons that leave an image's media with its owner: the main app's
 * `OWNER_MEDIA_EXEMPT_BLOCKS` (src/shared/utils/image-blocked.ts). An allow-list: any other reason withholds.
 */
export const OWNER_MEDIA_EXEMPT_BLOCKS: readonly string[] = ['AiNotVerified'];

/**
 * Whether an image's owner may be served its media: the main app's `ownerMediaAllowed`
 * (src/server/common/image-block-marker.ts) with its `reviewedBlocks` flag off, the stricter reading.
 * A block reason decides alone; with none, a Blocked scan withholds.
 */
export function ownerMediaAllowed(image: {
  ingestion: string | null;
  blockedFor: string | null;
}): boolean {
  if (image.blockedFor != null) return OWNER_MEDIA_EXEMPT_BLOCKS.includes(image.blockedFor);
  return image.ingestion !== 'Blocked';
}

/** The url to hand an image's owner, or null where `ownerMediaAllowed` withholds the media. */
export function ownerMediaUrl(image: {
  url: string | null;
  ingestion: string | null;
  blockedFor: string | null;
}): string | null {
  return image.url && ownerMediaAllowed(image) ? image.url : null;
}
