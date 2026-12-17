import { capitalize } from 'lodash-es';
import {
  getEligibleUpgradePlans,
  pickClosestPlanByPrice,
} from '~/components/Stripe/memberships.util';
import type { SubscriptionProductMetadata } from '~/server/schema/subscriptions.schema';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { formatRewardsBoost, getAccountTypeLabel } from '~/utils/buzz';
import { formatPriceForDisplay, numberWithCommas } from '~/utils/number-helpers';

export type InlineMembershipOffer = { headline: string; detail: string; priceLabel: string };

type Plan = Parameters<typeof getEligibleUpgradePlans>[0][number];

/**
 * What `InlineMembershipUpsell` shows, as plain strings, so a surface that can't render the React card
 * (the Training Studio element) offers the same plan. Null when the site can't sell an upgrade.
 */
export function getInlineMembershipOffer({
  products,
  subscription,
  features,
  selectedUnitAmount,
}: {
  products: Plan[];
  subscription: Parameters<typeof getEligibleUpgradePlans>[1];
  features: Pick<
    FeatureAccess,
    'disablePayments' | 'prepaidMemberships' | 'membershipsV2' | 'privateModels'
  >;
  selectedUnitAmount?: number;
}): InlineMembershipOffer | null {
  // The same gates as useCanUpgrade.
  if (features.disablePayments && !features.prepaidMemberships) return null;
  if (!features.membershipsV2) return null;

  const eligible = getEligibleUpgradePlans(products, subscription);
  const target = selectedUnitAmount
    ? pickClosestPlanByPrice(eligible, selectedUnitAmount)
    : eligible[0];
  if (!target) return null;

  const meta = (target.metadata ?? {}) as SubscriptionProductMetadata;
  const tier = meta.tier ?? 'free';
  const monthlyBuzz = Number(meta.monthlyBuzz ?? 0);
  const rewardsMultiplier = Number(meta.rewardsMultiplier ?? 1);
  const purchasesMultiplier = Number(meta.purchasesMultiplier ?? 1);
  const buzzLabel = meta.buzzType ? `${getAccountTypeLabel(meta.buzzType)} Buzz` : 'Buzz';
  const buzzHeadline =
    monthlyBuzz > 0 ? `${numberWithCommas(monthlyBuzz)} ${buzzLabel}` : buzzLabel;
  const perkBits: string[] = [];
  if (rewardsMultiplier > 1) perkBits.push(`${formatRewardsBoost(rewardsMultiplier)} rewards`);
  if (purchasesMultiplier > 1) {
    const pct = Math.round((purchasesMultiplier - 1) * 100);
    perkBits.push(`+${pct}% on purchases`);
  }
  if (features.privateModels) perkBits.push('private models');
  perkBits.push('high-priority generation');
  perkBits.push('exclusive cosmetics');

  return {
    headline: `${buzzHeadline} + Pro perks.`,
    detail: `Unlock ${capitalize(tier)}: ${perkBits.join(', ')}`,
    priceLabel: `$${formatPriceForDisplay(target.price.unitAmount ?? 0, undefined, {
      decimals: false,
    })}/mo`,
  };
}
