import { describe, expect, it } from 'vitest';
import { optOutRefusesPurchase } from '~/server/services/mystery-box.service';

// To whoever wants to make the opt-out refuse like the kill switch: a pending claim may already be
// charged, and refusing its retry leaves the buyer charged with no box (purchaseStateUnknown).
describe('the Show Mystery Boxes opt-out refuses new purchases, never a pending one', () => {
  it('refuses a new purchase from a buyer who hid boxes', () => {
    expect(optOutRefusesPurchase(true, null)).toBe(true);
  });

  it('lets a pending, possibly charged, purchase finish', () => {
    expect(optOutRefusesPurchase(true, { transactionId: 't1' })).toBe(false);
  });

  it('refuses nothing for a buyer who shows boxes', () => {
    expect(optOutRefusesPurchase(false, null)).toBe(false);
    expect(optOutRefusesPurchase(undefined, null)).toBe(false);
  });
});
