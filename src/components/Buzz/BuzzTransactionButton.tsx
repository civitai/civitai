import type { ButtonProps } from '@mantine/core';
import { Badge, Button, Text, useComputedColorScheme } from '@mantine/core';
import { Tooltip } from '~/components/MantineOverlays';
import { IconAlertTriangleFilled } from '@tabler/icons-react';
import clsx from 'clsx';
import React from 'react';
import { CurrencyBadge } from '~/components/Currency/CurrencyBadge';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { Currency } from '~/shared/utils/prisma/enums';
import { useBuzzTransaction } from './buzz.utils';
import type { BuzzSpendType } from '~/shared/constants/buzz.constants';
import { useBuzzCurrencyConfig } from '~/components/Currency/useCurrencyConfig';
import { getBuzzTypeDistribution } from '~/utils/buzz';
import { useQueryBuzz } from '~/components/Buzz/useBuzz';
import { useAvailableBuzz } from '~/components/Buzz/useAvailableBuzz';

type Props = ButtonProps &
  Partial<React.ButtonHTMLAttributes<HTMLButtonElement>> & {
    buzzAmount: number;
    message?: string | ((requiredBalance: number) => string);
    label: React.ReactNode;
    onPerformTransaction?: () => void;
    purchaseSuccessMessage?: (purchasedBalance: number) => React.ReactNode;
    size?: ButtonProps['size'];
    performTransactionOnPurchase?: boolean;
    showPurchaseModal?: boolean;
    error?: string;
    accountTypes?: BuzzSpendType[];
    /**
     * Spend EXACTLY these types, skipping the domain-currency append `accountTypes` goes through.
     * For surfaces where the buyer picks one currency and the server charges only that one — a
     * distribution across two would pass the balance check and then fail the charge.
     */
    exactAccountTypes?: BuzzSpendType[];
    showTypePct?: boolean;
    priceReplacement?: React.ReactNode;
    // Force the buzz color (button + amount badge) instead of deriving it from
    // the funding-account distribution — e.g. when the user explicitly picks
    // which Buzz type to spend.
    colorType?: BuzzSpendType;
    /** For a narrow column: a small gap before the price, and the label wraps instead of spilling. */
    compact?: boolean;
  };

export function BuzzTransactionButton({
  buzzAmount,
  onPerformTransaction,
  purchaseSuccessMessage,
  message = "You don't have enough funds. Buy or earn more Buzz to perform this action",
  performTransactionOnPurchase = true,
  label,
  size,
  loading,
  showPurchaseModal = true,
  error,
  accountTypes,
  exactAccountTypes,
  showTypePct = false,
  priceReplacement,
  colorType,
  compact,
  ...buttonProps
}: Props) {
  const domainAccountTypes = useAvailableBuzz(accountTypes);
  const allowedAccountTypes = exactAccountTypes ?? domainAccountTypes;
  const features = useFeatureFlags();
  const colorScheme = useComputedColorScheme('dark');
  const {
    data: { accounts },
  } = useQueryBuzz(allowedAccountTypes);
  const baseType = accounts[0]?.type;
  const { conditionalPerformTransaction, hasRequiredAmount, isLoadingBalance } = useBuzzTransaction(
    {
      message,
      purchaseSuccessMessage,
      performTransactionOnPurchase,
      accountTypes: allowedAccountTypes,
    }
  );

  const buzzTypeDistribution = getBuzzTypeDistribution({
    accounts,
    buzzAmount,
  });

  // Blue can't be bought, so a blue-only button must not promise a purchase flow that won't open.
  const canBuyMore = accounts.some((account) => account.purchasable);

  const mainBuzzColor = Object.entries(buzzTypeDistribution.amt).reduce(
    (max, [key, amount]) =>
      amount > (buzzTypeDistribution.amt[max as BuzzSpendType] || 0) ? key : max,
    Object.keys(buzzTypeDistribution.amt)[0] || baseType
  ) as BuzzSpendType;

  const colorConfig = useBuzzCurrencyConfig(colorType ?? mainBuzzColor);

  if (!features.buzz) return null;

  const onClick = () => {
    if (!showPurchaseModal) return;
    if (!onPerformTransaction) return;
    if (!features.buzz) return onPerformTransaction(); // Just perform whatever it is we need

    conditionalPerformTransaction(buzzAmount, onPerformTransaction);
  };

  const hasCost = buzzAmount > 0;

  return (
    <Button
      color={error ? 'red.9' : hasCost || loading ? colorConfig.color : 'blue'}
      {...buttonProps}
      onClick={loading ? undefined : onPerformTransaction ? onClick : undefined}
      px={8}
      styles={{
        label: { width: '100%' },
      }}
      size={size}
      disabled={buttonProps.disabled || !!error || isLoadingBalance || loading}
      className={clsx('text-white', compact && '!h-auto min-h-[30px] py-1', buttonProps?.className)}
      classNames={{
        inner: clsx('flex items-center justify-between', compact ? 'gap-1' : 'gap-8'),
        label: 'flex items-center justify-center w-full gap-1',
      }}
    >
      <Text
        fz={size ?? 14}
        ta={!hasCost || !priceReplacement ? 'center' : 'start'}
        fw={600}
        style={{ flex: 1 }}
        className={clsx('@max-xs:!text-sm', compact && 'whitespace-normal leading-tight')}
      >
        {label}
      </Text>
      {priceReplacement}
      {(hasCost || loading) && !priceReplacement && (
        <CurrencyBadge
          currency={Currency.BUZZ}
          unitAmount={buzzAmount}
          displayCurrency={false}
          radius={buttonProps?.radius ?? 'sm'}
          py={12}
          pl={4}
          pr={8}
          loading={loading}
          textColor={colorConfig.color}
          color={colorScheme === 'dark' ? 'dark.8' : 'gray.2'}
          variant="filled"
          className="!h-[24px] !py-0"
          typeDistribution={showTypePct ? buzzTypeDistribution : undefined}
        >
          {!hasRequiredAmount(buzzAmount) && (
            <Tooltip
              label={canBuyMore ? 'Insufficient Buzz. Click to buy more' : 'Insufficient Buzz'}
              style={{ textTransform: 'capitalize' }}
              maw={250}
              multiline
              withArrow
              withinPortal
            >
              <IconAlertTriangleFilled
                color="red"
                size={12}
                fill="currentColor"
                style={{ marginRight: 4 }}
              />
            </Tooltip>
          )}
        </CurrencyBadge>
      )}
      {error && !hasCost && (
        <Tooltip
          label={error ?? 'There was an error'}
          maw={200}
          multiline
          withArrow
          withinPortal
          opened // Forcefully open because button is disabled
          // style={{ whiteSpace: 'normal' }}
        >
          <Badge
            color="dark.8"
            variant="filled"
            radius={buttonProps?.radius ?? 'sm'}
            py={10}
            px={8}
          >
            <IconAlertTriangleFilled color="red" size={12} fill="currentColor" />
          </Badge>
        </Tooltip>
      )}
    </Button>
  );
}
