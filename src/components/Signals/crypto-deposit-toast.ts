import type { RouterOutput } from '~/types/router';
import { getDisplayName } from '~/utils/string-helpers';

type SupportedCurrencyGroup = RouterOutput['nowPayments']['getSupportedCurrencies'][number];

const IN_PROGRESS_STATUSES = ['confirming', 'confirmed', 'sending'];

/** The toast for a deposit status update, or null when the update deserves none. */
export function cryptoDepositToast(
  status: string,
  currencyDisplay: string,
  outcomeAmount?: number
): { title: string; message: string; color: string } | null {
  if (status === 'finished') {
    const buzzAmount = outcomeAmount ? Math.floor(outcomeAmount * 1000) : null;
    return {
      title: 'Crypto Deposit Complete',
      message: buzzAmount
        ? `You received ${buzzAmount.toLocaleString()} Buzz from your ${currencyDisplay} deposit.`
        : `Your ${currencyDisplay} deposit has been processed.`,
      color: 'green',
    };
  }
  if (IN_PROGRESS_STATUSES.includes(status)) {
    return {
      title: 'Crypto Deposit Detected',
      message: `Your ${currencyDisplay} deposit is being confirmed on-chain.`,
      color: 'blue',
    };
  }
  return null;
}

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
 * The toast for a deposit update, naming its currency from the supported-currency list. The list is
 * only consulted for an update that gets a toast: `cached` first (the deposit UI has usually loaded
 * it), else one `fetch`, else the bare code. Nothing reads the list before an update arrives.
 */
export async function resolveDepositToast(
  update: { status: string; currency: string; outcomeAmount?: number },
  currencies: {
    cached: () => SupportedCurrencyGroup[] | undefined;
    fetch: () => Promise<SupportedCurrencyGroup[]>;
  }
) {
  if (!cryptoDepositToast(update.status, update.currency, update.outcomeAmount)) return null;
  const list = currencies.cached() ?? (await currencies.fetch().catch(() => undefined));
  return cryptoDepositToast(
    update.status,
    currencyDisplayName(list, update.currency),
    update.outcomeAmount
  );
}
