import { Button, Card, Group, Stack, Text, ThemeIcon } from '@mantine/core';
import { IconArrowRight, IconDiamond } from '@tabler/icons-react';
import { NextLink } from '~/components/NextLink/NextLink';
import { useDialogContext } from '~/components/Dialog/DialogProvider';
import { getInlineMembershipOffer } from '~/components/Stripe/inline-membership-offer';
import { useActiveSubscription, useCanUpgrade } from '~/components/Stripe/memberships.util';
import { usePaymentProvider } from '~/components/Payments/usePaymentProvider';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { trpc } from '~/utils/trpc';

type Props = {
  selectedUnitAmount?: number;
  className?: string;
};

export function InlineMembershipUpsell({ selectedUnitAmount, className }: Props) {
  const currentUser = useCurrentUser();
  const features = useFeatureFlags();
  const paymentProvider = usePaymentProvider();
  const canUpgrade = useCanUpgrade();
  const { subscription } = useActiveSubscription();
  const dialog = useDialogContext();
  const enabled = !!currentUser && canUpgrade && !!features.membershipsV2;

  const { data: products = [] } = trpc.subscriptions.getPlans.useQuery(
    { paymentProvider },
    { enabled }
  );

  if (!enabled) return null;

  const offer = getInlineMembershipOffer({ products, subscription, features, selectedUnitAmount });
  if (!offer) return null;

  return (
    <Card padding="sm" radius="md" className={className}>
      <Group justify="space-between" align="center" wrap="nowrap" gap="sm">
        <Group gap="sm" wrap="nowrap" style={{ minWidth: 0 }}>
          <ThemeIcon size={32} radius="xl" variant="light" color="grape" className="shrink-0">
            <IconDiamond size={18} />
          </ThemeIcon>
          <Stack gap={2} style={{ minWidth: 0 }}>
            <Text size="sm" fw={700}>
              {offer.headline}
            </Text>
            <Text size="xs" c="dimmed" truncate>
              {offer.detail}
            </Text>
          </Stack>
        </Group>
        <Button
          component={NextLink}
          href="/pricing"
          onClick={() => dialog.onClose?.()}
          size="compact-sm"
          radius="xl"
          variant="light"
          color="grape"
          rightSection={<IconArrowRight size={14} />}
          className="shrink-0"
        >
          {offer.priceLabel}
        </Button>
      </Group>
    </Card>
  );
}
