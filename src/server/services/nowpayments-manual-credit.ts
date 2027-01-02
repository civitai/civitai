import { dbRead } from '~/server/db/client';
import { getUserBuzzTransactionsResponse } from '~/server/schema/buzz.schema';
import { buzzService } from '~/server/services/buzz.service';
import type { BuzzAccountType } from '~/shared/constants/buzz.constants';
import { TransactionType } from '~/shared/constants/buzz.constants';
import dayjs from '~/shared/utils/dayjs';

// Where a hand grant for a deposit can land, and the types it is made as. Goodwill grants are made
// as Rewards to yellow or blue. Compensation is left out: automated, and numerous enough on a
// creator's account to exhaust the scan.
const HAND_GRANT_TYPES = [TransactionType.Tip, TransactionType.Incentive, TransactionType.Refund];
const SCANS: [BuzzAccountType, TransactionType[]][] = [
  ['yellow', [...HAND_GRANT_TYPES, TransactionType.Reward]],
  ['blue', [...HAND_GRANT_TYPES, TransactionType.Reward]],
  ['green', HAND_GRANT_TYPES],
  ['cashPending', HAND_GRANT_TYPES],
  ['cashSettled', HAND_GRANT_TYPES],
];
const SCAN_PAGE_SIZE = 200;
const SCAN_MAX_PAGES = 20;
// A scan that refuses or holds when it cannot finish reads deeper: an unread page could hold the grant.
const DEEP_SCAN_MAX_PAGES = 100;
// When a deep scan stops reading new pages: the webhook and a member's own check wait on it.
const DEEP_SCAN_BUDGET_MS = 60_000;

export type ManualCredit = {
  /** What `acknowledge` names: the ledger key, or date|sender|amount when the row has none. */
  ref: string;
  date: string;
  type: string;
  amount: number;
  accountType: string;
  fromAccountId: number;
  description: string | null;
  externalTransactionId: string | null;
  /**
   * The payment a Support top-up Reward says it paid by hand (`details.kind` "hand-paid…",
   * `details.entityId` the paymentId); 'unreadable' when its entityId is not one. Null otherwise.
   */
  handPaidFor: number | 'unreadable' | null;
};

export type ManualCreditMatch = ManualCredit & {
  strength: 'hard' | 'soft';
  why: string;
  fromStaff: boolean;
  /** Set on a hand-paid top-up marker: it covers the deposit whoever sent it. */
  handPaid?: 'paid' | 'unreadable';
};

const containsPaymentId = (text: string, paymentId: number) =>
  new RegExp(`(?<!\\d)${paymentId}(?!\\d)`).test(text);

/** Support cites a payin hash by its first few characters ("tx 0xbf7255…"), so any 6+ hex prefix counts. */
const containsPayinHashPrefix = (text: string, payinHash: string) => {
  const hash = payinHash.toLowerCase().replace(/^0x/, '');
  for (const [, run] of text.toLowerCase().matchAll(/(?:0x)?([0-9a-f]{6,})/g))
    if (hash.startsWith(run)) return true;
  return false;
};

const DEPOSIT_KEYWORDS =
  /\b(?:crypto|deposit|nowpayments|payin|usdt|payment|disbursement)|\b(?:np|btc|eth|tx)\b/i;
const SOFT_AMOUNT_TOLERANCE = 0.5;

/**
 * Whether a credit to the depositing user may already cover this payment. Hard matches cite the
 * payment and cannot be overridden; soft matches look like a hand grant for a deposit and can be,
 * by a moderator naming them in `acknowledge`.
 *
 * The soft tolerance is wide because hand grants are valued at payment time and NowPayments
 * settles later, so a hand grant for this payment rarely matches the settled amount.
 */
export function matchManualCredit(
  credit: ManualCredit,
  ctx: { paymentId: number; payinHash: string | null; expectedBuzz: number; fromStaff: boolean }
): Pick<ManualCreditMatch, 'strength' | 'why' | 'handPaid'> | null {
  // Only a Reward can carry the marker: users can tip with any details, but cannot create Rewards.
  if (credit.type === 'Reward' && credit.handPaidFor === ctx.paymentId)
    return { strength: 'hard', why: 'hand-paid top-up names the payment', handPaid: 'paid' };
  if (credit.type === 'Reward' && credit.handPaidFor === 'unreadable')
    // It may be for another of the user's deposits: holds the automatic credit, but a moderator can
    // acknowledge it.
    return {
      strength: 'soft',
      why: 'hand-paid top-up with unreadable entityId',
      handPaid: 'unreadable',
    };
  const text = [credit.description, credit.externalTransactionId].filter(Boolean).join(' ');
  if (containsPaymentId(text, ctx.paymentId))
    return { strength: 'hard', why: 'cites the payment id' };
  if (ctx.payinHash && containsPayinHashPrefix(text, ctx.payinHash))
    return { strength: 'hard', why: 'cites the payin hash' };

  if (!ctx.fromStaff) return null;
  if (credit.description && DEPOSIT_KEYWORDS.test(credit.description))
    return { strength: 'soft', why: 'staff grant mentioning a deposit' };
  // Rewards and Refunds from the bank are mostly automated (ad impressions, generation refunds), so
  // their amount says nothing; only Tips and Incentives are matched on it.
  const amountCounts = credit.type === 'Tip' || credit.type === 'Incentive';
  if (
    amountCounts &&
    Math.abs(credit.amount - ctx.expectedBuzz) <= ctx.expectedBuzz * SOFT_AMOUNT_TOLERANCE
  )
    return { strength: 'soft', why: 'staff grant near the deposit amount' };
  return null;
}

const HAND_PAID_KIND = /^hand-paid/;

function readHandPaidFor(details: { entityId?: number } | null | undefined) {
  const kind = (details as Record<string, unknown> | null | undefined)?.kind;
  if (typeof kind !== 'string' || !HAND_PAID_KIND.test(kind)) return null;
  const id = details?.entityId;
  return typeof id === 'number' && Number.isSafeInteger(id) ? id : 'unreadable';
}

/** A time limit for a scan, and a count of what it read. */
export type ScanBudget = {
  /** Epoch ms after which no new page is read: the scan throws, or is incomplete. */
  deadline: number;
  pages: number;
  /** Pages read for the longest pair; pairs are read together, so it sets the scan's duration. */
  longestPair: number;
};

/**
 * Every credit of a scanned type into the user's accounts since `start`. A pair with more than
 * `maxPages` throws, unless `overflowed` is given: then it keeps the newest and is named there.
 */
async function getCreditsSince(
  userId: number,
  start: Date,
  maxPages: number,
  overflowed?: string[],
  budget?: ScanBudget
) {
  const pairs = SCANS.flatMap(([accountType, types]) =>
    types.map((type) => ({ accountType, type }))
  );
  // Read the pairs together: the deposit webhook waits on this scan.
  const perPair = await Promise.all(
    pairs.map(async ({ accountType, type }) => {
      // Keyed by content, because consecutive pages overlap.
      const credits = new Map<string, ManualCredit>();
      let cursor: Date | undefined;
      for (let page = 0; ; page++) {
        if (page === maxPages) {
          if (!overflowed)
            throw new Error(`Too many ${TransactionType[type]} transactions to scan`);
          overflowed.push(`${accountType} ${TransactionType[type]}`);
          break;
        }
        if (budget) {
          if (Date.now() >= budget.deadline) {
            if (!overflowed) throw new Error('the scan ran out of time');
            overflowed.push(`${accountType} ${TransactionType[type]}`);
            break;
          }
          budget.pages++;
          budget.longestPair = Math.max(budget.longestPair, page + 1);
        }
        const data = await buzzService.getAccountTransactions(userId, {
          accountType,
          query: { type, start, cursor, limit: SCAN_PAGE_SIZE, descending: true },
        });
        const parsed = getUserBuzzTransactionsResponse.parse(data);
        for (const t of parsed.transactions) {
          if (t.toAccountId !== userId || t.fromAccountId === userId) continue;
          const externalTransactionId = t.externalTransactionId ?? null;
          const credit: ManualCredit = {
            ref: externalTransactionId ?? `${t.date.toISOString()}|${t.fromAccountId}|${t.amount}`,
            date: t.date.toISOString(),
            type: TransactionType[t.type],
            amount: t.amount,
            accountType,
            fromAccountId: t.fromAccountId,
            description: t.description ?? null,
            externalTransactionId,
            handPaidFor: readHandPaidFor(t.details),
          };
          credits.set(JSON.stringify(credit), credit);
        }
        if (!parsed.cursor || parsed.transactions.length === 0) break;
        // The cursor is the date of the next unread row, cut to the millisecond; rounding it up keeps
        // that row in the next page.
        cursor = new Date(parsed.cursor.getTime() + 1);
      }
      return [...credits.values()];
    })
  );
  return perPair.flat();
}

export async function findManualCredits(
  userId: number,
  ctx: {
    paymentId: number;
    payinHash: string | null;
    expectedBuzz: number;
    since: Date;
    maxPages?: number;
  },
  overflowed?: string[],
  budget?: ScanBudget
) {
  const maxPages = ctx.maxPages ?? DEEP_SCAN_MAX_PAGES;
  const credits = await getCreditsSince(userId, ctx.since, maxPages, overflowed, budget);
  const senderIds = [...new Set(credits.map((c) => c.fromAccountId).filter((id) => id !== 0))];
  const moderators = senderIds.length
    ? await dbRead.user.findMany({
        where: { id: { in: senderIds }, isModerator: true },
        select: { id: true },
      })
    : [];
  const staff = new Set([0, ...moderators.map((m) => m.id)]);

  const matches: ManualCreditMatch[] = [];
  for (const credit of credits) {
    const fromStaff = staff.has(credit.fromAccountId);
    // A creator's Rewards are mostly from other users' actions; only a staff Reward can be a hand
    // grant, unless it carries the hand-paid marker.
    const marker = credit.handPaidFor === ctx.paymentId || credit.handPaidFor === 'unreadable';
    if (credit.type === 'Reward' && !fromStaff && !marker) continue;
    const match = matchManualCredit(credit, { ...ctx, fromStaff });
    if (match) matches.push({ ...credit, ...match, fromStaff });
  }
  return matches;
}

/** Where a scan for hand grants starts: the day of margin covers clock skew. */
export const handGrantScanStart = (paymentCreatedAt: Date) =>
  dayjs.utc(paymentCreatedAt).subtract(1, 'day').toDate();

const SCAN_FALLBACK_DAYS = 7;

/**
 * The hand grants that stop an automatic credit of this deposit, and the ones only worth flagging.
 * Only staff grants hold a deposit: anyone can tip a description citing a public payin hash.
 */
export async function findHandGrantsForDeposit(
  userId: number,
  ctx: {
    paymentId: number;
    payinHash: string | null;
    expectedBuzz: number;
    paymentCreatedAt: Date | null | undefined;
    /** For a caller that holds the deposit when the scan is incomplete. */
    deep?: boolean;
  }
) {
  const since = handGrantScanStart(
    ctx.paymentCreatedAt ?? dayjs.utc().subtract(SCAN_FALLBACK_DAYS, 'day').toDate()
  );
  // What was not read. The caller decides whether to hold on it: always holding would strand every
  // deposit of an account with that many refunds a day.
  const overflowed: string[] = [];
  const maxPages = ctx.deep ? DEEP_SCAN_MAX_PAGES : SCAN_MAX_PAGES;
  const budget = ctx.deep
    ? { deadline: Date.now() + DEEP_SCAN_BUDGET_MS, pages: 0, longestPair: 0 }
    : undefined;
  const matches = await findManualCredits(userId, { ...ctx, since, maxPages }, overflowed, budget);
  const handPaid = matches.filter((m) => m.handPaid === 'paid');
  const unreadable = matches.filter((m) => m.handPaid === 'unreadable');
  const covering = matches.filter((m) => m.strength === 'hard' && m.fromStaff && !m.handPaid);
  const settled = handPaid.length > 0;
  return {
    handPaid,
    covering: settled ? [] : covering,
    unreadable: settled || covering.length ? [] : unreadable,
    possible: settled || covering.length || unreadable.length ? [] : matches,
    overflowed,
  };
}
