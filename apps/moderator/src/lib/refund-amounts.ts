import type { RefundAccount } from '$lib/workflow-refund';

/** How much of a request's charge a refund gives back: the moderator's choice. */
export type RefundChoice = 'whole' | 'share' | 'custom' | 'none';

/** Per account, what is left to give back. */
export const refundLeft = (accounts: readonly RefundAccount[]): Record<string, number> =>
  Object.fromEntries(
    accounts.map((a) => [a.accountType, Math.max(0, a.charged - a.refunded)] as const)
  );

/**
 * The amount per account for a refund choice, never over what is left there. `whole` is everything
 * left; `share` is each charge × released ÷ outputs, rounded down (an overturn's released outputs);
 * `custom` splits `amount` (at most what is left in all) across accounts in proportion to what is left
 * in each, rounded down, with the remainder given a Buzz at a time, so the parts add up to `amount`.
 */
export function refundAmounts(
  accounts: readonly RefundAccount[],
  choice:
    | { kind: 'whole' }
    | { kind: 'share'; released: number; outputs: number }
    | { kind: 'custom'; amount: number }
): Record<string, number> {
  const left = refundLeft(accounts);
  const out: Record<string, number> = {};
  if (choice.kind === 'custom') {
    const totalLeft = Object.values(left).reduce((t, n) => t + n, 0);
    const wanted = Math.min(Math.max(0, Math.floor(choice.amount)), totalLeft);
    if (!wanted) return out;
    const parts = accounts.map((a) => {
      const exact = (wanted * left[a.accountType]) / totalLeft;
      return { accountType: a.accountType, amount: Math.floor(exact), rest: exact % 1 };
    });
    let remainder = wanted - parts.reduce((t, p) => t + p.amount, 0);
    for (const p of [...parts].sort((a, b) => b.rest - a.rest)) {
      if (!remainder) break;
      if (p.amount < left[p.accountType]) (p.amount += 1), (remainder -= 1);
    }
    for (const p of parts) if (p.amount > 0) out[p.accountType] = p.amount;
    return out;
  }
  for (const a of accounts) {
    let amount = left[a.accountType];
    if (choice.kind === 'share')
      amount =
        choice.outputs > 0
          ? Math.floor((a.charged * Math.min(choice.released, choice.outputs)) / choice.outputs)
          : 0;
    amount = Math.min(amount, left[a.accountType]);
    if (amount > 0) out[a.accountType] = amount;
  }
  return out;
}

/** "60 green, 30 blue", for a confirm or a log line. */
export const formatRefundAmounts = (amounts: Record<string, number>) =>
  Object.entries(amounts)
    .map(([accountType, amount]) => `${amount.toLocaleString('en-US')} ${accountType}`)
    .join(', ') || 'nothing';
