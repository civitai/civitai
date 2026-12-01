import {
  GENERATION_TIP_TRANSACTION_PREFIX,
  TransactionType,
} from '~/shared/constants/buzz.constants';
import { getDisplayName } from '~/utils/string-helpers';

// Generation tips are stored as Compensation (peak/pool accounting reads that type), so the
// transactions page tells them apart by the externalTransactionId prefix, display only.
export const GENERATION_TIP_LABEL = 'Tip';
export const GENERATION_TIP_FILTER = 'Generation tip';

type DisplayRow = { type: TransactionType; externalTransactionId?: string | null };

export function isGenerationTip(row: DisplayRow) {
  return (
    row.type === TransactionType.Compensation &&
    !!row.externalTransactionId?.startsWith(GENERATION_TIP_TRANSACTION_PREFIX)
  );
}

/** "App Author Fee", not the enum key "AppAuthorFee". */
export function getTransactionTypeLabel(type: TransactionType) {
  return getDisplayName(TransactionType[type]);
}

export function getTransactionBadgeLabel(row: DisplayRow) {
  return isGenerationTip(row) ? GENERATION_TIP_LABEL : getTransactionTypeLabel(row.type);
}

const typeFilter = (type: TransactionType) => ({
  value: TransactionType[type],
  label: getTransactionTypeLabel(type),
});

/** The `/user/transactions` type filter. Each `value` goes through `getServerTransactionType`. */
export const TRANSACTION_TYPE_FILTER_OPTIONS: { value: string; label: string }[] = [
  typeFilter(TransactionType.Tip),
  typeFilter(TransactionType.Reward),
  typeFilter(TransactionType.Generation),
  typeFilter(TransactionType.Refund),
  typeFilter(TransactionType.Training),
  typeFilter(TransactionType.Purchase),
  typeFilter(TransactionType.Bounty),
  typeFilter(TransactionType.Sell),
  typeFilter(TransactionType.Compensation),
  { value: GENERATION_TIP_FILTER, label: GENERATION_TIP_FILTER },
  typeFilter(TransactionType.Donation),
  typeFilter(TransactionType.Bid),
  typeFilter(TransactionType.Redeemable),
  typeFilter(TransactionType.Fee),
  typeFilter(TransactionType.AppAuthorFee),
];

// The good/collected-content rewards are stored as "Buzz Reward: Content that you posted was
// liked/collected…" (base.reward.ts adds the prefix), and the page rewrites "Content" to name the
// entity. Matched as that exact phrase: an unanchored 'Content' rewrote model names too, e.g.
// "AI chat: ContentWriter" became "AI chat: A userWriter".
const LEADING_CONTENT = /^(Buzz Reward: )?Content(?= that you posted )/;

/**
 * The description line for a row. A merged workflow row is its charge, so it shows the charge's
 * description; the refund's own text goes with the refund row.
 */
export function getTransactionDescription(row: { description?: string | null }, label?: string) {
  const description = row.description || undefined;
  if (!description || !label) return description;
  return description.replace(
    LEADING_CONTENT,
    (_match, prefix?: string) => `${prefix ?? ''}A ${label.toLowerCase()}`
  );
}

/** "+11" for a credit, "-12" for a debit, and a plain "0" for a fully refunded workflow. */
export function formatSignedAmount(amount: number) {
  return `${amount > 0 ? '+' : ''}${amount.toLocaleString()}`;
}

// ── One row per orchestration workflow ───────────────────────────────────────
// A workflow is charged up front as a Generation (details.workflowId) and later partly refunded as a
// Refund naming the same workflow, so a cheap chat used to list a "Generation -12" and a "Refund +11"
// per model step. The transaction list and the CSV export fold the two into one net row, and the
// spent/gained chart nets the refund against the spend (`buildTransactionsReportQuery`). The tRPC
// list response still carries both gross legs; the page folds them.

/**
 * What makes a row a workflow refund: its type and the details key naming the workflow. ONE
 * definition, read by the row pairing below AND by the chart's ClickHouse netting, so the two cannot
 * disagree about which refund belongs to a workflow. The chart nets every such refund; only the row
 * pairing also needs the charge type.
 */
export const WORKFLOW_REFUND_TYPE = TransactionType.Refund;
export const WORKFLOW_ID_DETAILS_KEY = 'workflowId';
const WORKFLOW_CHARGE_TYPE = TransactionType.Generation;

export type WorkflowRefund = { grossAmount: number; refundAmount: number; refundDate: Date };

type PairableRow = DisplayRow & {
  date: Date;
  amount: number;
  fromAccountId: number;
  toAccountId: number;
  fromAccountType: string;
  toAccountType: string;
  details?: Record<string, unknown> | null;
};

function detailsWorkflowId(row: PairableRow) {
  const id = row.details?.[WORKFLOW_ID_DETAILS_KEY];
  return typeof id === 'string' && id ? id : undefined;
}

// The identity both legs must share exactly: the workflow, the account the Buzz left and came back
// to, and the currency it moved in.
function pairKey(workflowId: string, accountId: number, accountType: string) {
  return JSON.stringify([workflowId, accountId, accountType]);
}

function chargeKey(row: PairableRow) {
  if (row.type !== WORKFLOW_CHARGE_TYPE || row.amount >= 0) return undefined;
  const workflowId = detailsWorkflowId(row);
  return workflowId && pairKey(workflowId, row.fromAccountId, row.fromAccountType);
}

function refundKey(row: PairableRow) {
  if (row.type !== WORKFLOW_REFUND_TYPE || row.amount <= 0) return undefined;
  // Every orchestration refund carries details.workflowId; its external id names the account TYPE,
  // not the account, so it is not an identity here.
  const workflowId = detailsWorkflowId(row);
  return workflowId && pairKey(workflowId, row.toAccountId, row.toAccountType);
}

/** charge -> its refund, for every identity held by exactly one charge and exactly one refund. */
function pairWorkflowRefunds<T extends PairableRow>(rows: T[]) {
  const charges = new Map<string, T[]>();
  const refunds = new Map<string, T[]>();
  for (const row of rows) {
    const asCharge = chargeKey(row);
    if (asCharge) charges.set(asCharge, [...(charges.get(asCharge) ?? []), row]);
    const asRefund = refundKey(row);
    if (asRefund) refunds.set(asRefund, [...(refunds.get(asRefund) ?? []), row]);
  }

  const refundFor = new Map<T, T>();
  for (const [key, matchedCharges] of charges) {
    const matchedRefunds = refunds.get(key);
    if (matchedCharges.length !== 1 || !matchedRefunds || matchedRefunds.length !== 1) continue;
    refundFor.set(matchedCharges[0], matchedRefunds[0]);
  }
  return refundFor;
}

function applyWorkflowRefunds<T extends PairableRow>(
  rows: T[],
  refundFor: Map<T, T>
): Array<T & { workflowRefund?: WorkflowRefund }> {
  const absorbed = new Set(refundFor.values());
  return rows.flatMap((row) => {
    if (absorbed.has(row)) return [];
    const refund = refundFor.get(row);
    if (!refund) return [row];
    return [
      {
        ...row,
        amount: row.amount + refund.amount,
        workflowRefund: {
          grossAmount: row.amount,
          refundAmount: refund.amount,
          refundDate: refund.date,
        },
      },
    ];
  });
}

/**
 * Folds each workflow's Refund into its Generation charge: one row, at the charge's position and
 * time, carrying the net amount and both gross legs. Pairs only when exactly one charge and exactly
 * one refund share the identity; anything else is returned untouched (the same object).
 */
export function mergeWorkflowRefunds<T extends PairableRow>(rows: T[]) {
  return applyWorkflowRefunds(rows, pairWorkflowRefunds(rows));
}

/**
 * Merges over every loaded page as one list, so a refund on one page folds into its charge on the
 * next. Until the charge's page loads the refund shows on its own, then folds in.
 */
export function mergeWorkflowRefundsAcrossPages<T extends PairableRow>(pages: T[][]) {
  return mergeWorkflowRefunds(pages.flat());
}

// How long after its charge a refund may land and still fold into it across an export slice
// boundary. A generation workflow is refunded when it finishes, which is minutes, not a day.
export const WORKFLOW_REFUND_CARRY_MS = 24 * 60 * 60 * 1000;

/**
 * The streaming form, for an export walked in newest-first batches too large to hold at once. Each
 * `push` returns the rows that are final; the rows within `carryMs` of the batch's oldest row are held
 * back, since their charge or refund may be in the next batch, and are emitted ahead of it (they are
 * newer than all of it, so order is kept). A pair already found is never cut in two: the hold-back
 * grows upward to take in both legs of any pair it holds one leg of. `flush` returns what is left.
 *
 * A pair further apart than `carryMs` that straddles a batch boundary stays two rows.
 */
export function createWorkflowRefundMerger<T extends PairableRow>(
  carryMs = WORKFLOW_REFUND_CARRY_MS
) {
  let held: T[] = [];
  return {
    push(batch: T[]) {
      const rows = held.concat(batch);
      if (!rows.length) return [];
      const refundFor = pairWorkflowRefunds(rows);
      const index = new Map(rows.map((row, i) => [row, i]));
      const horizon = rows[rows.length - 1].date.getTime() + carryMs;

      let cut = rows.length;
      while (cut > 0 && rows[cut - 1].date.getTime() < horizon) cut--;
      // Never cut a pair: when either leg is held, hold both (and everything between, to keep the
      // order). The cut only moves up, so a pair brought in by one move is caught on the next pass.
      const pairs = [...refundFor].map(([charge, refund]) => [
        index.get(charge)!,
        index.get(refund)!,
      ]);
      for (let moved = true; moved; ) {
        moved = false;
        for (const [a, b] of pairs) {
          const top = Math.min(a, b);
          if (Math.max(a, b) >= cut && top < cut) {
            cut = top;
            moved = true;
          }
        }
      }

      held = rows.slice(cut);
      return applyWorkflowRefunds(rows.slice(0, cut), refundFor);
    },
    flush() {
      const rows = held;
      held = [];
      return mergeWorkflowRefunds(rows);
    },
  };
}

/** Rows to show for a type-filter choice. Compensation hides tips; the tip choice shows only tips. */
export function filterTransactionsByDisplayType<T extends DisplayRow>(
  rows: T[],
  selected: string | null
) {
  if (selected === GENERATION_TIP_FILTER) return rows.filter(isGenerationTip);
  if (selected === TransactionType[TransactionType.Compensation])
    return rows.filter((row) => !isGenerationTip(row));
  return rows;
}

/** The server filters by stored type, so the tip choice queries Compensation and narrows client side. */
export function getServerTransactionType(selected: string | null) {
  if (selected == null) return undefined;
  if (selected === GENERATION_TIP_FILTER) return TransactionType.Compensation;
  return TransactionType[selected as keyof typeof TransactionType];
}
