import { describe, expect, it } from 'vitest';
import { getInlineMembershipOffer } from '~/components/Stripe/inline-membership-offer';

const plan = (tier: string, unitAmount: number, meta: Record<string, unknown> = {}) => ({
  price: { unitAmount },
  metadata: { tier, ...meta },
});
const bronze = plan('bronze', 1000, { monthlyBuzz: 10000, rewardsMultiplier: 1.5 });
const silver = plan('silver', 2500, { monthlyBuzz: 25000 });
const gold = plan('gold', 5000, { monthlyBuzz: 50000 });
const products = [bronze, silver, gold];
const features = {
  disablePayments: false,
  prepaidMemberships: false,
  membershipsV2: true,
  privateModels: false,
};
const subscribedTo = (p: ReturnType<typeof plan>) => ({ product: { metadata: p.metadata } });

describe('getInlineMembershipOffer', () => {
  it('offers a non-member the first plan, worded as the checkout card shows it', () => {
    expect(getInlineMembershipOffer({ products, subscription: null, features })).toEqual({
      headline: '10,000 Buzz + Pro perks.',
      detail: 'Unlock Bronze: 50% more rewards, high-priority generation, exclusive cosmetics',
      priceLabel: '$10/mo',
    });
  });

  it('offers a member only a tier above theirs', () => {
    const offer = getInlineMembershipOffer({
      products,
      subscription: subscribedTo(bronze),
      features,
    });
    expect(offer?.detail).toMatch(/^Unlock Silver:/);
  });

  it('offers a top-tier member nothing', () => {
    expect(
      getInlineMembershipOffer({ products, subscription: subscribedTo(gold), features })
    ).toBeNull();
  });

  it('picks the plan closest to the selected amount', () => {
    const offer = getInlineMembershipOffer({
      products,
      subscription: null,
      features,
      selectedUnitAmount: 4000,
    });
    expect(offer?.priceLabel).toBe('$50/mo');
  });

  it('offers nothing where the site cannot sell a membership', () => {
    const args = { products, subscription: null };
    expect(
      getInlineMembershipOffer({ ...args, features: { ...features, disablePayments: true } })
    ).toBeNull();
    expect(
      getInlineMembershipOffer({ ...args, features: { ...features, membershipsV2: false } })
    ).toBeNull();
    expect(
      getInlineMembershipOffer({
        ...args,
        features: { ...features, disablePayments: true, prepaidMemberships: true },
      })
    ).not.toBeNull();
  });
});
