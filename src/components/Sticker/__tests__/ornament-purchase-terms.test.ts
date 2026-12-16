import { describe, expect, it } from 'vitest';
import { stickerPurchaseTerms } from '~/components/Sticker/sticker.util';

// Ornaments have no `data.uses` (owning one lets you hang it once a day), so without their own branch
// the shop labels them "Unlimited uses", which promises something the tree rule refuses.
describe('stickerPurchaseTerms for a Tree Farm ornament', () => {
  it('says once a day, not unlimited', () => {
    expect(stickerPurchaseTerms({ url: 'x', event: 'treefarm2026', ornament: true })).toEqual({
      usesLabel: '1 hang per 24 hours',
      extraUseLabel: null,
    });
  });

  it('leaves an ordinary unlimited sticker as unlimited', () => {
    expect(stickerPurchaseTerms({ url: 'x' }).usesLabel).toBe('Unlimited uses');
  });
});
