import * as z from 'zod';
import { LISTING_MANIFEST_TEXT_MAX } from '@civitai/app-assistant';

/**
 * The open app's listing text as App Assistant reads it from its block.manifest.json
 * (`listingManifestTextOf`), sent with each listing read: each key optional, capped as the reader
 * caps it.
 */
export const assistantListingManifestSchema = z.object({
  name: z.string().max(LISTING_MANIFEST_TEXT_MAX.name).optional(),
  description: z.string().max(LISTING_MANIFEST_TEXT_MAX.description).optional(),
  tagline: z.string().max(LISTING_MANIFEST_TEXT_MAX.tagline).optional(),
  category: z.string().max(LISTING_MANIFEST_TEXT_MAX.category).optional(),
  bugs: z.string().max(LISTING_MANIFEST_TEXT_MAX.bugs).optional(),
  repository: z.string().max(LISTING_MANIFEST_TEXT_MAX.repository).optional(),
  contentRating: z.string().max(LISTING_MANIFEST_TEXT_MAX.contentRating).optional(),
});

/** `appListings.getMyAssistantListing`'s input, and the runner route's body less its grant. */
export const assistantListingReadSchema = z.object({
  /** The open app's key (its listing's slug). Never trusted: looked up as the caller. */
  app: z.string().min(1).max(64),
  /** Make the app's draft listing first when it has none. */
  ensure: z.boolean(),
  manifest: assistantListingManifestSchema.nullable(),
});
