// Apart from app-listing-assets, which reaches listing-problems through app-access:
// listing-problems reads this (docs/dev/import-cycles.md).

export type ListingAssetCompleteness = {
  iconId: number | null;
  coverId: number | null;
  screenshotCount: number;
};

export type MissingAsset = 'icon' | 'cover' | 'screenshots';

export type ListingAssetsCompleteResult =
  | { complete: true }
  | { complete: false; missing: MissingAsset[] };

/**
 * Pure completeness check: a listing is asset-complete when it has an icon AND a
 * cover AND at least one screenshot. Returns the structured set of what's
 * missing (never throws) so a caller can build a precise error.
 */
export function checkListingAssetsComplete(
  listing: ListingAssetCompleteness
): ListingAssetsCompleteResult {
  const missing: MissingAsset[] = [];
  if (listing.iconId == null) missing.push('icon');
  if (listing.coverId == null) missing.push('cover');
  if (!(listing.screenshotCount > 0)) missing.push('screenshots');
  return missing.length === 0 ? { complete: true } : { complete: false, missing };
}
