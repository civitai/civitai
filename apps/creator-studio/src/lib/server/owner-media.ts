import { ownerMediaAllowed } from '@civitai/shared/owner-media';

/** The url to hand an image's owner, or null where `ownerMediaAllowed` withholds the media. */
export function ownerMediaUrl(image: {
  url: string | null;
  ingestion: string | null;
  blockedFor: string | null;
}): string | null {
  return image.url && ownerMediaAllowed(image) ? image.url : null;
}
