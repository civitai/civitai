import { describe, expect, it } from 'vitest';
import { shopItemCredit } from '~/shared/utils/cosmetic-shop-rotation';

const mod = { id: 1, username: 'a-moderator' };
const maker = { id: 2, username: 'a-creator' };

describe('shopItemCredit', () => {
  it('credits nobody for an official cosmetic, even when a moderator listed it', () => {
    expect(shopItemCredit({ cosmetic: { creator: null }, addedBy: mod })).toBeNull();
  });

  it("credits a creator's cosmetic to its creator, not its lister", () => {
    expect(shopItemCredit({ cosmetic: { creator: maker }, addedBy: mod })).toBe(maker);
  });

  it('credits a pack (no cosmetic) to its lister', () => {
    expect(shopItemCredit({ cosmetic: null, addedBy: maker })).toBe(maker);
  });
});
