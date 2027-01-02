import type { ButtonProps } from '@mantine/core';
import { Button, Card, Center, Divider, Group, Select, Stack, Text, Title } from '@mantine/core';
import { IconChevronDown, IconGauge, IconGift } from '@tabler/icons-react';
import { planLimitText } from '~/components/Account/usage/usage-limit-tiers';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { SpotlightGlow, SpotlightSurface } from '~/components/SpotlightCard/SpotlightBorderCard';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import {
  DowngradeFeedbackModal,
  MembershipUpgradeModal,
} from '~/components/Stripe/MembershipChangePrevention';
import { shortenPlanInterval } from '~/components/Stripe/stripe.utils';
import { SubscribeButton } from '~/components/Stripe/SubscribeButton';
import { benefitIconSize, PlanBenefitList } from '~/components/Subscriptions/PlanBenefitList';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { constants } from '~/server/common/constants';
import type { SubscriptionProductMetadata } from '~/server/schema/subscriptions.schema';
import type { SubscriptionPlan, UserSubscription } from '~/server/services/subscriptions.service';
import { capitalize, getStripeCurrencyDisplay } from '~/utils/string-helpers';
import { getPlanDetails } from '~/components/Subscriptions/getPlanDetails';
import { useSelectedPriceId } from '~/components/Subscriptions/useSelectedPriceId';
import { PaymentProvider } from '~/shared/utils/prisma/enums';
import { getBuzzMembershipPrice, isMembershipActive } from '~/shared/utils/buzz-membership';
import { numberWithCommas } from '~/utils/number-helpers';
import Router from 'next/router';
import { BuzzTransactionButton } from '~/components/Buzz/BuzzTransactionButton';
import { submissionIntent, withPaymentIntentKey } from '~/components/Buzz/payment-intent-keys';
import { openConfirm } from '~/components/Dialog/Common/ConfirmDialog';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

type PlanCardProps = {
  product: SubscriptionPlan;
  subscription?: UserSubscription | null;
};

const subscribeBtnProps: Record<string, Partial<ButtonProps>> = {
  upgrade: {
    color: 'blue',
    variant: 'filled',
  },
  downgrade: {
    color: 'gray',
    variant: 'filled',
  },
  active: {
    color: 'gray',
    variant: 'outline',
  },
  subscribe: {
    color: 'blue',
    variant: 'filled',
  },
} as const;

export function PlanCard({ product, subscription }: PlanCardProps) {
  const features = useFeatureFlags();
  const hasActiveSubscription = subscription?.status === 'active';
  const meta = (product.metadata ?? {}) as SubscriptionProductMetadata;
  const subscriptionMeta = (subscription?.product.metadata ?? {}) as SubscriptionProductMetadata;
  const isBuzzPurchase = !!meta.buzzPurchase;
  // Green and yellow memberships can be held at the same time; a Buzz-purchased one cannot
  // live alongside either. So holding any membership blocks the BUZZ card's button and
  // nothing else — cash cards keep their own upgrade/downgrade rules.
  //
  // Not `hasActiveSubscription`, which reads a status: a lapsed row keeps `status = 'active'`
  // until something reconciles it, and trialing/other non-'active' states are still rejected
  // by the purchase guard.
  const buzzPurchaseBlocked = isBuzzPurchase && !!subscription && isMembershipActive(subscription);
  const subscriptionIsBuzzPurchase = !!subscriptionMeta.buzzPurchase;
  // Tier-matching would let a Buzz membership claim the CASH card of the same tier, showing
  // "Manage your Membership" on a plan the user hasn't bought and hiding the upgrade they're
  // entitled to. Across the Buzz/cash boundary only an exact product match counts.
  const crossesBuzzBoundary = subscriptionIsBuzzPurchase !== isBuzzPurchase;
  const _isActivePlan =
    hasActiveSubscription &&
    (subscription?.product?.id === product.id ||
      (!crossesBuzzBoundary &&
        // @ts-ignore product metadata will always have tier
        subscription?.product?.metadata?.tier === product.metadata?.tier));
  const defaultPriceId = _isActivePlan
    ? subscription?.price.id ?? product.defaultPriceId
    : product.defaultPriceId;
  const [priceId, setPriceId] = useSelectedPriceId({
    prices: product.prices,
    defaultPriceId,
    // Stripe pins a customer to one billing currency on their first invoice, and it cannot
    // change. We cannot read that pin client-side, but an existing subscription's price is
    // proof of it: Stripe accepted that price, so its currency is the pinned one. Preselect
    // the sibling in that currency so the amount shown is the amount charged — the server
    // substitutes it either way, and the plan-change path charges with no confirmation
    // screen in between.
    //
    // `subscription` arrives LATE on /pricing — the plans are prefetched server-side, the
    // subscription is a plain client query — so this hook derives the selection on every
    // render rather than freezing it at mount. See useSelectedPriceId for why.
    pinnedCurrency: subscription?.price.currency,
  });
  const price = product.prices.find((p) => p.id === priceId) ?? product.prices[0];
  const siteBuzzType = features.isGreen ? 'green' : 'yellow';
  const buzzPrice = getBuzzMembershipPrice({
    unitAmount: price.unitAmount ?? 0,
    buzzPrice: meta.buzzPrice,
  });
  const planDetails = getPlanDetails(product, features, price.interval === 'year') ?? {};
  const limitTiers = trpc.user.getUsageLimitTiers.useQuery(undefined, { staleTime: 5 * 60_000 });
  const benefits = [
    ...(planDetails.benefits ?? []),
    ...(limitTiers.data ?? []).flatMap((entry) => {
      const text = planLimitText(entry, meta.tier);
      return text
        ? [
            {
              key: entry.id,
              icon: <IconGauge size={benefitIconSize} />,
              content: <Text>{text}</Text>,
            },
          ]
        : [];
    }),
  ];
  const { image } = planDetails;
  const isSameInterval = _isActivePlan && subscription?.price.interval === price.interval;
  const isUpgrade =
    hasActiveSubscription &&
    (constants.memberships.tierOrder.indexOf(meta.tier) >
      constants.memberships.tierOrder.indexOf(subscriptionMeta.tier ?? '') ||
      (subscription?.price.interval === 'month' && price.interval === 'year'));
  const isDowngrade =
    hasActiveSubscription &&
    (constants.memberships.tierOrder.indexOf(meta.tier) <
      constants.memberships.tierOrder.indexOf(subscriptionMeta.tier ?? '') ||
      (subscription?.price.interval === 'year' && price.interval === 'month'));

  const isActivePlanDiffInterval = _isActivePlan && !isSameInterval;
  const isActivePlan = _isActivePlan && isSameInterval;

  const btnProps = isActivePlan
    ? subscribeBtnProps.active
    : isUpgrade
    ? subscribeBtnProps.upgrade
    : isDowngrade
    ? subscribeBtnProps.downgrade
    : subscribeBtnProps.subscribe;

  // A Buzz membership is on the Civitai provider, so a plain provider comparison would
  // disable every cash plan for someone holding one. Paid memberships take priority over
  // Buzz ones, so they must stay purchasable.
  const disabledDueToProvider =
    !!subscription &&
    !subscriptionIsBuzzPurchase &&
    subscription.product.provider !== product.provider;
  const disabledDueToYearlyPlan =
    !!subscription && subscription.price.interval === 'year' && price.interval === 'month';

  const redirectToPrepaidPage = features.disablePayments && features.prepaidMemberships;
  const ctaDisabled =
    disabledDueToProvider ||
    disabledDueToYearlyPlan ||
    (features.disablePayments && !redirectToPrepaidPage);

  const metadata = (subscription?.product?.metadata ?? {
    tier: 'free',
  }) as SubscriptionProductMetadata;

  const utils = trpc.useUtils();
  const purchaseWithBuzz = trpc.subscriptions.purchaseWithBuzz.useMutation({
    onSuccess: async () => {
      await utils.subscriptions.invalidate();
      showSuccessNotification({
        title: 'Membership activated',
        message: 'Your perks are available now. Enjoy!',
      });
      Router.push('/user/membership');
    },
    onError: (error) =>
      showErrorNotification({
        title: 'Unable to purchase membership',
        error: new Error(error.message),
      }),
  });
  const buyWithBuzz = (priceId: string) =>
    withPaymentIntentKey(submissionIntent('buzz-membership', { priceId }), (idempotencyKey) =>
      purchaseWithBuzz.mutateAsync({ priceId, idempotencyKey })
    ).catch(() => undefined); // onError has told the user

  return (
    <SpotlightSurface className="h-full">
      <SpotlightGlow className="-inset-px rounded-xl" color="rgba(190,75,219,0.15)" size={400} />

      <Card className="relative z-[1] h-full overflow-hidden rounded-xl border border-dark-4 p-0 dark:bg-dark-7">
        <Stack justify="space-between" className="h-full">
          <Stack gap={0}>
            {/* Top section — darker with gradient + spotlight */}
            <div className="relative overflow-hidden bg-dark-8 p-5 pb-4">
              {/* Subtle gradient tint */}
              <div
                className="pointer-events-none absolute inset-0"
                style={{
                  background:
                    'linear-gradient(135deg, rgba(190,75,219,0.1) 0%, rgba(190,75,219,0.02) 100%)',
                }}
              />
              <SpotlightGlow local color="rgba(190,75,219,0.12)" size={250} />

              <Stack gap="md" className="relative">
                <Title className="text-center text-xl @sm:text-2xl" order={2} mb="sm">
                  {product.name}
                </Title>
                {image && (
                  <Center>
                    <div className="mb-[10px] w-24 @sm:mb-0 @sm:w-32">
                      <EdgeMedia src={image} className="size-full object-cover" />
                    </div>
                  </Center>
                )}
                <Stack gap={0} align="center">
                  <Group justify="center" gap={4} align="flex-end">
                    <Text className="text-5xl font-bold" align="center" lh={1}>
                      {isBuzzPurchase
                        ? numberWithCommas(buzzPrice)
                        : getStripeCurrencyDisplay(price.unitAmount, price.currency)}
                    </Text>
                    <Text align="center" c="dimmed">
                      {isBuzzPurchase ? 'Buzz' : ''} / {shortenPlanInterval(price.interval)}
                    </Text>
                  </Group>
                  {!isBuzzPurchase && (
                    <Select
                      // Upper-cased in the data, not only by the `uppercase` class below:
                      // the two payment providers spell the same currency differently
                      // (Stripe lower-case, the other upper-case), so the label a user sees
                      // should not depend on which catalog the product came from.
                      data={product.prices.map((p) => ({
                        label: p.currency.toUpperCase(),
                        value: p.id,
                      }))}
                      value={priceId}
                      onChange={(val) => val && setPriceId(val)}
                      allowDeselect={false}
                      variant="unstyled"
                      w={50}
                      withCheckIcon={false}
                      rightSection={<IconChevronDown size={14} />}
                      rightSectionWidth={20}
                      // The card's sections are overflow-hidden and would clip the dropdown.
                      comboboxProps={{ width: 80, position: 'bottom', withinPortal: true }}
                      classNames={{
                        root: 'mt-[2px] border-b-2 border-b-current',
                        input: 'h-[20px] min-h-[20px] text-start uppercase',
                        option:
                          'justify-center whitespace-nowrap px-[4px] text-center uppercase data-[checked]:bg-dark-5 data-[checked]:font-bold',
                        section: 'mr-0',
                      }}
                    />
                  )}
                </Stack>

                {priceId && (
                  <>
                    {isBuzzPurchase ? (
                      // Already on this exact plan — send them to manage it rather than
                      // offering a purchase they can't make.
                      isActivePlan ? (
                        <Button
                          radius="xl"
                          {...subscribeBtnProps.active}
                          component={Link}
                          href="/user/membership"
                        >
                          Manage your Membership
                        </Button>
                      ) : // A disabled Mantine Button still navigates when rendered as an
                      // anchor, so drop the link entirely while a membership is active.
                      buzzPurchaseBlocked ? (
                        <Button radius="xl" {...subscribeBtnProps.subscribe} disabled>
                          Membership already active
                        </Button>
                      ) : (
                        <BuzzTransactionButton
                          buzzAmount={buzzPrice}
                          disabled={buzzPrice <= 0}
                          loading={purchaseWithBuzz.isPending}
                          label={`Get ${capitalize(meta?.tier)} with Buzz`}
                          onPerformTransaction={() =>
                            openConfirm({
                              title: 'Confirm your membership',
                              message: (
                                <Stack gap="xs">
                                  <Text>
                                    {capitalize(meta?.tier)} membership, 1 {price.interval}
                                  </Text>
                                  <Text fw={600}>
                                    {numberWithCommas(buzzPrice)} {capitalize(siteBuzzType)} Buzz
                                  </Text>
                                </Stack>
                              ),
                              labels: { confirm: 'Pay with Buzz' },
                              onConfirm: () => buyWithBuzz(price.id),
                            })
                          }
                          radius="xl"
                        />
                      )
                    ) : isActivePlan ? (
                      <Button radius="xl" {...btnProps} component={Link} href="/user/membership">
                        Manage your Membership
                      </Button>
                    ) : redirectToPrepaidPage ? (
                      <Button component={Link} href="/purchase/buzz" radius="xl" {...btnProps}>
                        Purchase Buzz
                      </Button>
                    ) : isDowngrade ? (
                      <Button
                        radius="xl"
                        {...btnProps}
                        disabled={ctaDisabled}
                        onClick={() => {
                          dialogStore.trigger({
                            component: DowngradeFeedbackModal,
                            props: {
                              priceId,
                              upcomingVaultSizeKb: meta.vaultSizeKb,
                              fromTier: subscriptionMeta.tier,
                              toTier: meta.tier,
                            },
                          });
                        }}
                      >
                        Downgrade to {capitalize(meta?.tier)}{' '}
                        {isActivePlanDiffInterval ? ' (Monthly)' : ''}
                      </Button>
                    ) : isUpgrade ? (
                      <Button
                        radius="xl"
                        {...btnProps}
                        disabled={ctaDisabled}
                        onClick={() => {
                          dialogStore.trigger({
                            component: MembershipUpgradeModal,
                            props: {
                              priceId,
                              meta: planDetails,
                              price,
                            },
                          });
                        }}
                      >
                        Upgrade to {capitalize(meta?.tier)}{' '}
                        {isActivePlanDiffInterval ? ' (Annual)' : ''}
                      </Button>
                    ) : (
                      <SubscribeButton
                        priceId={priceId}
                        disabled={ctaDisabled}
                        forceProvider={
                          meta.buzzType === 'green' ? PaymentProvider.Stripe : undefined
                        }
                      >
                        <Button radius="xl" {...btnProps}>
                          {isActivePlan
                            ? `You are ${capitalize(meta?.tier)}`
                            : `Subscribe to ${capitalize(meta?.tier)}`}
                        </Button>
                      </SubscribeButton>
                    )}
                    {features.giftMemberships &&
                      !isBuzzPurchase &&
                      product.provider === PaymentProvider.Stripe &&
                      ['bronze', 'silver', 'gold'].includes(meta.tier) && (
                        <Button
                          radius="xl"
                          variant="subtle"
                          color="gray"
                          leftSection={<IconGift size={16} />}
                          component={Link}
                          href={`/pricing/gift?tier=${meta.tier}`}
                        >
                          Gift this tier
                        </Button>
                      )}
                  </>
                )}
              </Stack>
            </div>

            {/* Divider above features */}
            <Divider className="border-dark-5" />

            {/* Benefits section — slightly darker than default */}
            {benefits && (
              <div className="bg-dark-8/50 p-5 pt-4">
                <PlanBenefitList
                  benefits={benefits}
                  tier={meta?.tier}
                  // Buzz products carry no colour — they're sold on both sites — so the
                  // colour-specific default perks resolve off the current site instead.
                  buzzType={isBuzzPurchase ? siteBuzzType : meta.buzzType}
                  creatorProgramDisabled={isBuzzPurchase}
                />
              </div>
            )}
          </Stack>
        </Stack>
      </Card>
    </SpotlightSurface>
  );
}
