import { useCallback } from 'react';
import { showNotification } from '@mantine/notifications';
import { resolveDepositToast } from '~/components/Signals/crypto-deposit-toast';
import { useSignalConnection } from '~/components/Signals/SignalsProvider';
import { SignalMessages } from '~/server/common/enums';
import { trpc } from '~/utils/trpc';

type CryptoDepositSignalData = {
  paymentId: string;
  status: string;
  amount: number;
  currency: string;
  outcomeAmount?: number;
};

/**
 * Mounted on every page for every signed-in user, but a deposit update is rare: the supported
 * currency list (only used to name the currency in the toast) is read when one ARRIVES, never on
 * mount — see `resolveDepositToast`.
 */
export const useCryptoDepositSignal = () => {
  const queryUtils = trpc.useUtils();

  const onDepositUpdate = useCallback(
    async (data: CryptoDepositSignalData) => {
      // Invalidate deposit history so the transaction list refreshes
      queryUtils.nowPayments.getDepositHistory.invalidate();
      if (data.status === 'finished') queryUtils.buzz.getBuzzAccount.invalidate();

      const toast = await resolveDepositToast(data, {
        cached: () => queryUtils.nowPayments.getSupportedCurrencies.getData(),
        fetch: () =>
          queryUtils.nowPayments.getSupportedCurrencies.fetch(undefined, {
            staleTime: 5 * 60 * 1000,
          }),
      });
      if (toast) showNotification(toast);
    },
    [queryUtils]
  );

  useSignalConnection(SignalMessages.CryptoDepositUpdate, onDepositUpdate);
};
