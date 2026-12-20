import type React from 'react';

/** The currency groups a depositor can pay in now: coins NowPayments has off removed, empty groups dropped. */
export function payableCurrencies<G extends { networks: { availableForPayment?: boolean }[] }>(
  groups: G[]
): G[] {
  return groups
    .map((g) => ({ ...g, networks: g.networks.filter((n) => n.availableForPayment !== false) }))
    .filter((g) => g.networks.length > 0);
}

/**
 * The coin to switch to when the selection isn't in `groups`: the selected ticker's first network,
 * or the first ticker's when the whole ticker is gone. Null when the selection is fine or there is
 * nothing to pick.
 */
export function correctedSelection<
  N extends { code: string; chain?: string | null },
  G extends { ticker: string; networks: N[] }
>(
  groups: G[],
  selectedTicker: string,
  selectedCode: string
): { ticker: string; network: N } | null {
  const group = groups.find((g) => g.ticker === selectedTicker) ?? groups[0];
  if (!group?.networks.length) return null;
  if (group.ticker === selectedTicker && group.networks.some((n) => n.code === selectedCode))
    return null;
  return { ticker: group.ticker, network: group.networks[0] };
}

/** Fiat currency option used across crypto deposit UI. */
export type FiatOption = { value: string; label: string; symbol: string };

export const FIAT_OPTIONS: FiatOption[] = [
  { value: 'usd', label: 'USD', symbol: '$' },
  { value: 'eur', label: 'EUR', symbol: '€' },
  { value: 'gbp', label: 'GBP', symbol: '£' },
  { value: 'cad', label: 'CAD', symbol: 'C$' },
  { value: 'aud', label: 'AUD', symbol: 'A$' },
  { value: 'jpy', label: 'JPY', symbol: '¥' },
  { value: 'brl', label: 'BRL', symbol: 'R$' },
];

/** Quick lookup: fiat code -> symbol (e.g. "usd" -> "$") */
export const FIAT_SYMBOLS: Record<string, string> = Object.fromEntries(
  FIAT_OPTIONS.map((f) => [f.value, f.symbol])
);

/** Resolve symbol and label for a fiat code. */
export function getFiatDisplay(fiatCode: string) {
  const opt = FIAT_OPTIONS.find((f) => f.value === fiatCode);
  return {
    symbol: opt?.symbol ?? fiatCode.toUpperCase(),
    label: opt?.label ?? fiatCode.toUpperCase(),
  };
}

/** Shared card background style for the elevated "outer card" pattern. */
export const outerCardStyle: React.CSSProperties = {
  background: 'light-dark(var(--mantine-color-white), var(--mantine-color-dark-6))',
  boxShadow: 'light-dark(0 1px 3px rgba(0,0,0,0.12), 0 1px 3px rgba(0,0,0,0.5))',
};
