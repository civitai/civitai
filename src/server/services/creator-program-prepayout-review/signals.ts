import * as z from 'zod';
import { PAYMENT_REFUND_ACTIVITY_PREFIX } from '~/shared/constants/creator-program.constants';

const positive = z.number().positive();

export const prepayoutLimitsSchema = z.object({
  counterparty: positive,
  singlePayerShare: positive.max(1),
  singlePayerAmount: positive,
  payoutJump: positive,
  batchPayer: positive,
  youngPayerDays: positive,
  /** Only payouts at or above this percentile of the batch can count as a jump. */
  payoutJumpPercentile: positive.max(1),
  /** How many earlier payouts the jump compares against. */
  historyPeriods: z.number().int().min(1).max(12),
});
export type PrepayoutLimits = z.infer<typeof prepayoutLimitsSchema>;

export function parseLimits(raw: string | null | undefined): PrepayoutLimits | null {
  if (!raw) return null;
  try {
    const parsed = prepayoutLimitsSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export const PREPAYOUT_SIGNALS = [
  'counterparty',
  'restricted',
  'single-payer',
  'payout-jump',
  'batch-payer',
  'withheld-carried',
  'refunded-payment',
] as const;
export type PrepayoutSignal = (typeof PREPAYOUT_SIGNALS)[number];

export const SIGNAL_LABELS: Record<PrepayoutSignal, string> = {
  counterparty: 'two-way Buzz with one account',
  restricted: 'muted or under a pending restriction',
  'single-payer': 'one payer funded most of the earnings',
  'payout-jump': 'payout far above their usual',
  'batch-payer': 'funded by other creators in the same payout',
  'withheld-carried': 'withheld last cycle and up for a new decision',
  'refunded-payment': 'a payment of theirs was refunded or charged back',
};

export type Counterparty = { userId: number; received: number; sent: number };

export type CreatorMetrics = {
  userId: number;
  payoutCents: number;
  /** Bankable Buzz the creator received in the period, from users and the system. */
  bankable: number;
  /** Every user who paid the creator bankable Buzz in the period, with what the creator sent back. */
  counterparties: Counterparty[];
  /** The creator's payouts in the previous batches, most recent first. */
  priorPayoutsCents: number[];
  account: {
    muted: boolean;
    pendingRestriction: boolean;
    /** A payment of theirs was refunded or charged back recently (`REFUNDED_PAYMENT_SQL`). */
    refundedPayment?: boolean;
  };
};

export type BatchContext = {
  limits: PrepayoutLimits;
  payoutCutoffCents: number;
  batchCreatorIds: ReadonlySet<number>;
};

export type SignalDetail = { value: number; limit: number; counterpartyId?: number };

const twoWay = (c: Counterparty) => Math.min(c.received, c.sent);

export function median(values: number[]) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function payoutCutoffCents(payoutsCents: number[], percentile: number) {
  if (!payoutsCents.length) return Infinity;
  const sorted = [...payoutsCents].sort((a, b) => a - b);
  return sorted[Math.floor(percentile * (sorted.length - 1))];
}

export function evaluateCreator(metrics: CreatorMetrics, ctx: BatchContext) {
  const { limits } = ctx;
  const fired = new Map<PrepayoutSignal, SignalDetail>();

  const topExchange = [...metrics.counterparties].sort((a, b) => twoWay(b) - twoWay(a))[0];
  const maxTwoWay = topExchange ? twoWay(topExchange) : 0;
  if (maxTwoWay >= limits.counterparty)
    fired.set('counterparty', {
      value: maxTwoWay,
      limit: limits.counterparty,
      counterpartyId: topExchange.userId,
    });

  if (metrics.account.muted || metrics.account.pendingRestriction)
    fired.set('restricted', { value: 1, limit: 1 });

  if (metrics.account.refundedPayment) fired.set('refunded-payment', { value: 1, limit: 1 });

  const topPayer = [...metrics.counterparties].sort((a, b) => b.received - a.received)[0];
  if (topPayer && metrics.bankable > 0) {
    const share = topPayer.received / metrics.bankable;
    if (share >= limits.singlePayerShare && topPayer.received >= limits.singlePayerAmount)
      fired.set('single-payer', {
        value: topPayer.received,
        limit: limits.singlePayerAmount,
        counterpartyId: topPayer.userId,
      });
  }

  const usual = median(metrics.priorPayoutsCents);
  if (usual && metrics.payoutCents >= ctx.payoutCutoffCents) {
    const ratio = metrics.payoutCents / usual;
    if (ratio >= limits.payoutJump)
      fired.set('payout-jump', { value: ratio, limit: limits.payoutJump });
  }

  const fromBatch = metrics.counterparties
    .filter((c) => c.userId !== metrics.userId && ctx.batchCreatorIds.has(c.userId))
    .reduce((sum, c) => sum + c.received, 0);
  if (fromBatch >= limits.batchPayer)
    fired.set('batch-payer', { value: fromBatch, limit: limits.batchPayer });

  return fired;
}

/**
 * Whether user `u` had a payment refunded or a dispute lost recently, from their `ModActivity`
 * history. Stripe accepts disputes for up to 120 days after a charge.
 */
export const REFUNDED_PAYMENT_SQL = `EXISTS (
  SELECT 1 FROM "ModActivity" m
  WHERE m."entityType" = 'user' AND m."entityId" = u.id
    AND m."createdAt" > now() - interval '120 days'
    AND (m.activity LIKE '${PAYMENT_REFUND_ACTIVITY_PREFIX}%' OR m.activity LIKE 'chargeback:%')
)`;
