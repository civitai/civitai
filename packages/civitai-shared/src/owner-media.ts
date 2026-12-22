/**
 * The block reasons that leave an image's media with its owner: a hold the owner clears by adding
 * metadata, not a safety block. An allow-list, so any other reason, including one added later,
 * refuses the owner the media.
 */
export const OWNER_MEDIA_EXEMPT_BLOCKS: readonly string[] = ['AiNotVerified'];

/** Whether a block reason is one its owner can act on. Exact match: a combined value is not. */
export function isOwnerExemptBlock(blockedFor?: string | null): blockedFor is string {
  return blockedFor != null && OWNER_MEDIA_EXEMPT_BLOCKS.includes(blockedFor);
}

/**
 * Whether an image's owner may be served its media: it carries no block, or only an exempt one. A
 * block reason decides alone; with none, a Blocked scan withholds. For the owner a Blocked level
 * alone is a rating, not a block.
 */
export function ownerMediaAllowed(image: {
  ingestion: string | null;
  blockedFor: string | null;
}): boolean {
  if (image.blockedFor != null) return isOwnerExemptBlock(image.blockedFor);
  return image.ingestion !== 'Blocked';
}
