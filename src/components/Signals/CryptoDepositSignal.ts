import { useCallback } from 'react';
import { showNotification } from '@mantine/notifications';
import { cryptoDepositToast } from '~/components/Signals/crypto-deposit-toast';
import { useSignalConnection } from '~/components/Signals/SignalsProvider';
import { SignalMessages } from '~/server/common/enums';
import type { RouterOutput } from '~/types/router';
import { getDisplayName } from '~/utils/string-helpers';
import { trpc } from '~/utils/trpc';

type SupportedCurrencyGroup = RouterOutput['nowPayments']['getSupportedCurrencies'][number];

type CryptoDepositSignalData = {
  paymentId: string;
  status: string;
  amount: number;
  currency: string;
  outcomeAmount?: number;
};

/** How a deposit toast names `code`: "USDC on Polygon", or the bare code when it is not listed. */
export function currencyDisplayName(
  currencies: SupportedCurrencyGroup[] | undefined,
  code: string
): string {
  const wanted = code.toLowerCase();
  for (const group of currencies ?? []) {
    for (const net of group.networks) {
      if (net.code.toLowerCase() !== wanted) continue;
      const ticker = (net.ticker ?? group.ticker).toUpperCase();
      const network =
        group.networks.length > 1 && net.network
          ? ` on ${getDisplayName(net.network.toLowerCase())}`
          : '';
      return `${ticker}${network}`;
    }
  }
  return code.toUpperCase();
}

/**
 * Mounted on every page for every signed-in user, but a deposit update is rare: the currency list is
 * read when one ARRIVES, not on mount. The deposit UI has usually loaded it already, so this is
 * normally a cache read; otherwise one fetch, and the bare code if that fails.
 */
export const useCryptoDepositSignal = () => {
  const queryUtils = trpc.useUtils();

  const onDepositUpdate = useCallback(
    async (data: CryptoDepositSignalData) => {
      // Invalidate deposit history so the transaction list refreshes
      queryUtils.nowPayments.getDepositHistory.invalidate();
      if (data.status === 'finished') queryUtils.buzz.getBuzzAccount.invalidate();

      const currencies =
        queryUtils.nowPayments.getSupportedCurrencies.getData() ??
        (await queryUtils.nowPayments.getSupportedCurrencies
          .fetch(undefined, { staleTime: 5 * 60 * 1000 })
          .catch(() => undefined));

      const toast = cryptoDepositToast(
        data.status,
        currencyDisplayName(currencies, data.currency),
        data.outcomeAmount
      );
      if (toast) showNotification(toast);
    },
    [queryUtils]
  );

  useSignalConnection(SignalMessages.CryptoDepositUpdate, onDepositUpdate);
};
