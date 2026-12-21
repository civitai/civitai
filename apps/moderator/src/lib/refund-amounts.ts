import type { RefundAccount } from '$lib/workflow-refund';

/** How much of a request's charge a refund gives back: the moderator's choice. */
export type RefundChoice = 'whole' | 'share' | 'custom' | 'none';

/** A refund as sent: everything left, an overturn's released share, or a set amount. */
export type RefundRequest =
  | { kind: 'whole' }
  | { kind: 'share'; released: number; outputs: number }
  | { kind: 'custom'; amount: number };

/** Whether two refund requests ask for the same thing, field by field (a stored one's key order may differ). */
export const sameRefundRequest = (a: RefundRequest | null, b: RefundRequest | null) =>
  !a || !b
    ? a === b
    : a.kind === b.kind &&
      (a.kind !== 'custom' || a.amount === (b as typeof a).amount) &&
      (a.kind !== 'share' ||
        (a.released === (b as typeof a).released && a.outputs === (b as typeof a).outputs));

/** "a set amount of 120 Buzz", for a message about a refund already started. */
export const describeRefundRequest = (r: RefundRequest | undefined) =>
  !r
    ? 'another choice'
    : r.kind === 'custom'
    ? `a set amount of ${r.amount.toLocaleString('en-US')} Buzz`
    : r.kind === 'share'
    ? `the released share (${r.released} of ${r.outputs} outputs)`
    : 'all that was left';

/**
 * Why a set refund amount cannot be sent: it must be a whole number of Buzz above zero and, when what
 * is left is known, no more than that.
 */
export function customRefundAmountError(amount: number | null | undefined, left?: number) {
  if (!amount || !Number.isInteger(amount) || amount <= 0)
    return 'Enter a whole number of Buzz to refund.';
  if (left !== undefined && amount > left)
    return `Only ${left.toLocaleString('en-US')} Buzz is left to refund.`;
  return null;
}

/** Why the chosen refund cannot be sent yet: a set amount must be a whole number up to what is left;
 *  no refund needs its reason. */
export function refundChoiceBlocker(o: {
  choice: RefundChoice;
  amount: number | null;
  left: number;
  noRefundReason: string;
}): string | null {
  if (o.choice === 'custom') return customRefundAmountError(o.amount, o.left);
  if (o.choice === 'none' && !o.noRefundReason.trim())
    return 'Say why this overturn refunds nothing.';
  return null;
}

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
  choice: RefundRequest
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

/**
 * One decision's refund, given what it already paid per account: what was left before it paid
 * anything, and the parts its request still owes. The split is planned as if it had paid nothing, so
 * a retry lands on the same parts, and only the accounts it has not paid yet are owed.
 */
export function decisionOwed(
  accounts: readonly RefundAccount[],
  paid: Record<string, number>,
  request: RefundRequest
) {
  const asIfUnpaid = accounts.map((a) => ({
    ...a,
    refunded: Math.max(0, a.refunded - (paid[a.accountType] ?? 0)),
  }));
  const left = asIfUnpaid.reduce((t, a) => t + Math.max(0, a.charged - a.refunded), 0);
  const owed = Object.fromEntries(
    Object.entries(refundAmounts(asIfUnpaid, request)).filter(
      ([accountType]) => !(accountType in paid)
    )
  );
  return { left, owed };
}

/** "60 green, 30 blue", for a confirm or a log line. */
export const formatRefundAmounts = (amounts: Record<string, number>) =>
  Object.entries(amounts)
    .map(([accountType, amount]) => `${amount.toLocaleString('en-US')} ${accountType}`)
    .join(', ') || 'nothing';
