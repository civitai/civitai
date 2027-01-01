import { settlePaymentIntentKey, tipIntent } from '~/components/Buzz/payment-intent-keys';
import { useRouter } from 'next/router';
import type React from 'react';
import { useState } from 'react';
import { onPurchaseSuccessAction } from '~/components/Buzz/purchase-success';
import { useQueryBuzz, useSpendBalance } from '~/components/Buzz/useBuzz';
import { useAvailableBuzz } from '~/components/Buzz/useAvailableBuzz';
import { openDialog } from '~/components/Dialog/openDialog';
import type { BuyBuzzModalProps } from '~/components/Modals/BuyBuzzModal';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { useServerDomains } from '~/providers/AppProvider';
import { getClientStripe } from '~/utils/get-client-stripe';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';
import { QS } from '~/utils/qs';
import { useSyncAccount } from '~/hooks/useSyncAccount';
import { getAccountTypeLabel } from '~/utils/buzz';
import { trpc } from '~/utils/trpc';
import { useTrackEvent } from '../TrackView/track.utils';
import type { BuzzSpendType } from '~/shared/constants/buzz.constants';

export const useBuyBuzz = (): ((props: BuyBuzzModalProps) => void) => {
  const features = useFeatureFlags();
  const serverDomains = useServerDomains();
  const syncAccount = useSyncAccount();

  return async function (props: BuyBuzzModalProps) {
    if (!features.canBuyBuzz) {
      const query = { minBuzzAmount: props.minBuzzAmount };

      window.open(
        syncAccount(`//${serverDomains.green}/purchase/buzz?${QS.stringify(query)}`),
        '_blank',
        'noreferrer'
      );
    } else {
      openDialog(() => import('~/components/Modals/BuyBuzzModal'), props, { id: 'buy-buzz-modal' });
    }
  };
};

export const useBuzzTransaction = (opts?: {
  message?: string | ((requiredBalance: number) => string);
  purchaseSuccessMessage?: (purchasedBalance: number) => React.ReactNode;
  performTransactionOnPurchase?: boolean;
  accountTypes?: BuzzSpendType[];
}) => {
  const defaultAccountTypes = useAvailableBuzz();
  const {
    message,
    purchaseSuccessMessage,
    performTransactionOnPurchase,
    accountTypes = defaultAccountTypes,
  } = opts ?? {};

  const features = useFeatureFlags();
  const queryUtils = trpc.useUtils();

  const {
    data: { accounts, total },
    isLoading,
  } = useQueryBuzz(accountTypes);

  const onBuyBuzz = useBuyBuzz();
  const initialBuzzType = accounts[0]?.type;
  // The green site sells Green Buzz only: its buy window ignores a request for any other type.
  const canPurchase = accounts.some(
    (x) => x.purchasable && (!features.isGreen || x.type === 'green')
  );

  const { trackAction } = useTrackEvent();

  const tipUserMutation = trpc.buzz.tipUser.useMutation({
    async onSuccess(_, tip) {
      if (tip.idempotencyKey) settlePaymentIntentKey(tipIntent(tip), tip.idempotencyKey);
      await queryUtils.buzz.getBuzzAccount.invalidate();
    },
    onError(error, tip) {
      if (tip.idempotencyKey) settlePaymentIntentKey(tipIntent(tip), tip.idempotencyKey, error);
      showErrorNotification({
        title: 'Looks like there was an error sending your tip.',
        error: new Error(error.message),
      });
    },
  });

  const hasRequiredAmount = (buzzAmount: number) => total >= buzzAmount;
  const getSpendBalance = useSpendBalance(accountTypes);
  const [refetchingBalance, setRefetchingBalance] = useState(false);

  const conditionalPerformTransaction = (buzzAmount: number, onPerformTransaction: () => void) => {
    if (!features.buzz) return onPerformTransaction();

    if (isLoading || refetchingBalance) return;

    // buzzBalanceReuse: refetch a reused balance before the first spend gates on it.
    const pending = getSpendBalance();
    if (!pending) return gate(buzzAmount, onPerformTransaction, total);
    setRefetchingBalance(true);
    pending
      .then(
        (fresh) => gate(buzzAmount, onPerformTransaction, fresh),
        () => gate(buzzAmount, onPerformTransaction, total)
      )
      .finally(() => setRefetchingBalance(false));
  };

  const gate = (buzzAmount: number, onPerformTransaction: () => void, balance: number) => {
    const meetsRequirement = balance >= buzzAmount;

    if (!meetsRequirement) {
      trackAction({ type: 'NotEnoughFunds', details: { amount: buzzAmount } }).catch(
        () => undefined
      );

      if (!canPurchase) {
        const types = accountTypes.map(getAccountTypeLabel).join(' or ');
        showErrorNotification({
          title: 'Not enough Buzz',
          error: new Error(`You need at least ${buzzAmount} ${types} Buzz to perform this action.`),
        });

        return;
      }

      onBuyBuzz({
        message: typeof message === 'function' ? message(buzzAmount - balance) : message,
        minBuzzAmount: buzzAmount - balance,
        onPurchaseSuccess: onPurchaseSuccessAction(
          performTransactionOnPurchase,
          onPerformTransaction
        ),
        purchaseSuccessMessage,
        // At this point, because `canPurchase` is true, we can safely assume the first type is a purchasable type:
        initialBuzzType,
      });

      return;
    }

    // if

    onPerformTransaction();
  };

  return {
    hasRequiredAmount,
    conditionalPerformTransaction,
    tipUserMutation,
    isLoadingBalance: isLoading || refetchingBalance,
    canPurchase,
  };
};
