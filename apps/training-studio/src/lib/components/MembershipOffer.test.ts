import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import MembershipOffer from './MembershipOffer.svelte';

const offer = {
  headline: '10,000 Buzz + Pro perks.',
  detail: 'Unlock Bronze: high-priority generation',
  priceLabel: '$10/mo',
};

describe('MembershipOffer', () => {
  it('shows the offer with a new-tab link to the plans page', () => {
    const { body } = render(MembershipOffer, { props: { offer, pricingUrl: '/pricing' } });
    expect(body).toContain('data-testid="membership-offer"');
    expect(body).toContain('10,000 Buzz + Pro perks.');
    expect(body).toMatch(/<a[^>]*href="\/pricing"[^>]*target="_blank"/);
  }, 30_000);

  it('renders nothing without an offer, or without a plans page to link', () => {
    expect(
      render(MembershipOffer, { props: { offer: null, pricingUrl: '/pricing' } }).body
    ).not.toContain('membership-offer');
    expect(render(MembershipOffer, { props: { offer, pricingUrl: undefined } }).body).not.toContain(
      'membership-offer'
    );
  });

  it('sits below the refund line in both Review twins', () => {
    for (const twin of ['ReviewStep.svelte', 'ReviewStepElements.svelte']) {
      const src = readFileSync(join(__dirname, '../../routes', twin), 'utf8');
      const refund = src.indexOf('Refunded automatically if training fails');
      const card = src.indexOf('<MembershipOffer ');
      expect(refund, twin).toBeGreaterThan(0);
      expect(card, twin).toBeGreaterThan(refund);
    }
  });
});
