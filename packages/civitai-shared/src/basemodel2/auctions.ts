import { catalogue, getBaseModel } from './catalogue';

/**
 * A checkpoint of this base model can be auctioned for generation: it has an auction row.
 * Replaces `getCanAuctionForGeneration`.
 */
export function canAuction(key?: string | null): boolean {
  const b = getBaseModel(key);
  return !!b && catalogue.isSupported(b.id, 'auction');
}
