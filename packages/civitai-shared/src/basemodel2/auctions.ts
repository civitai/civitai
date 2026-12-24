import { catalogue, getBaseModel } from './catalogue';
import { getSurfaceKeyFor } from './surfaces';

/**
 * A checkpoint of this base model can be auctioned for generation: it has an auction row.
 */
export function canAuction(key?: string | null): boolean {
  const b = getBaseModel(key);
  return !!b && catalogue.isSupported(b.id, 'auction');
}

/**
 * The `AuctionBase.ecosystem` values an add-on of this base model bids under, best match first:
 * an auction keyed by the base model itself (ZImageTurbo), then its surface's.
 */
export function getAddonAuctionKeys(baseModelKey: string): string[] {
  const b = getBaseModel(baseModelKey);
  if (!b) return [];
  const surfaceKey = getSurfaceKeyFor(b.key);
  return [...new Set([b.key, ...(surfaceKey ? [surfaceKey] : [])])];
}
