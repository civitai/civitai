import { randomUUID } from 'crypto';
import { isSafeToRetry } from '@civitai/buzz';
import type { Prisma } from '@prisma/client';
import { TRPCError } from '@trpc/server';
import { dbWrite } from '~/server/db/client';
import { logToAxiom } from '~/server/logging/client';
import { getMultiAccountTransactionsByPrefix } from '~/server/services/buzz.service';
import { getBuzzApiStatus } from '~/server/utils/buzz-error';
import { ITEM_HOLDER_BUSY_MESSAGE, lockItemHolder } from '~/server/services/item-holder-lock';
import {
  isPrismaLockTimeout,
  isPrismaUniqueViolation,
  throwBadRequestError,
  throwRateLimitError,
} from '~/server/utils/errorHandling';
import { PURCHASE_ALREADY_COMPLETED_MESSAGE } from '~/shared/constants/cosmetic-shop.constants';
import { startOfDay } from '~/utils/date-helpers';

/**
 * Charging for a shop purchase whose external transaction id may have been used
 * before (a client resending its idempotency key).
 *
 * Every purchase first CLAIMS its charge prefix with a `CosmeticShopPurchaseClaim`
 * row, before any money moves. The claim, not the ledger's answer, decides what
 * a charge under a reused prefix means:
 *
 *   pending    an attempt reached the charge and its outcome is not settled.
 *              A retry under the same key resumes it, at the claimed amount.
 *   paid       granted. A retry is told the purchase is already complete.
 *   refunding  a refund was started and has not been confirmed. Nothing more
 *              happens under this key until someone reconciles it.
 *   refunded   the charge was reversed. A retry is refused; the client starts
 *              a new purchase with a new key.
 *
 * A claim refused by the ledger before any transaction existed is deleted, so
 * the key stays usable.
 *
 * The ledger answers an external id it has already seen with a 200 whose legs
 * are marked `duplicate` (see the measured note in block-goods.service.ts). Such
 * legs are granted against only when they belong to an earlier attempt of THIS
 * claim (it was pending before this request) and cover the claimed amount.
 * Anything else, including a 409, is "state unknown": no grant, payout or
 * refund. Ordinary declines are 400s and pass through as refusals.
 *
 * The outcome is reported as unknown, never as a refusal: a 4xx tells the client
 * nothing was charged and to retry with a fresh key.
 */

export const PURCHASE_STATE_UNKNOWN_MESSAGE =
  "We couldn't confirm this purchase. Check your cosmetics before trying again.";

/** The Axiom event name for a purchase that needs reconciling by hand. */
export const PURCHASE_STATE_UNKNOWN_LOG_NAME = 'shop-purchase-state-unknown';

export const SHOP_PURCHASE_CLAIM_STATUS = {
  pending: 'pending',
  refunding: 'refunding',
  refunded: 'refunded',
  paid: 'paid',
} as const;
const CLAIM = SHOP_PURCHASE_CLAIM_STATUS;

export type ShopChargeContext = {
  userId: number;
  shopItemId: number;
  /** The charge's external transaction id prefix. */
  transactionId: string;
  amount: number;
};

/**
 * The purchase may or may not have been paid for, and nothing was granted. Each
 * one needs reconciling by hand (grant or refund), so it is logged as its own
 * event with everything needed to find the charge.
 */
export function purchaseStateUnknown(
  context: ShopChargeContext & { error?: unknown; refundError?: unknown },
  reason: string
) {
  const { error, refundError, ...ids } = context;
  logToAxiom({
    name: PURCHASE_STATE_UNKNOWN_LOG_NAME,
    type: 'error',
    message: 'shop purchase state unknown',
    reason,
    ...ids,
    error: error instanceof Error ? error.message : error,
    refundError: refundError instanceof Error ? refundError.message : refundError,
  });
  return new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: PURCHASE_STATE_UNKNOWN_MESSAGE });
}

export type ShopPurchaseClaim = {
  transactionId: string;
  /** What to charge: the claimed amount, which on a resumed claim may differ from today's price. */
  amount: number;
  /** True when an earlier request wrote this claim and left it pending. */
  resumed: boolean;
};

export type ExistingShopPurchaseClaim = {
  userId: number;
  shopItemId: number;
  amount: number;
  status: string;
};

// `v2`: claims began with this prefix, so no key used under it has ledger
// history from before there was a claim to account for it. Box purchases started
// with claims, hence `v1`.
const PURCHASE_PREFIX = {
  item: 'cosmetic-purchase-v2',
  pack: 'cosmetic-pack-v2',
  box: 'item-purchase-v1',
  // A box paid in Blue under the daily allowance, found by this prefix to count it. Still starts
  // with the box prefix, which the moderator purchase tools match on.
  blueBox: 'item-purchase-v1-blue',
  // An event ornament paid in Blue under its own daily allowance; starts with the item prefix
  // for the same reason.
  blueItem: 'cosmetic-purchase-v2-blue',
} as const;
export type ShopPurchaseKind = keyof typeof PURCHASE_PREFIX;

/**
 * The buyer's purchases of a daily Blue kind this UTC day: paid, pending, or with a refund whose
 * outcome is unknown. A declined charge deletes its claim, so it does not count. Decides a claim
 * only under the buyer's `lockItemHolder`.
 *
 * shortcut: a day is the claim's creation day, which the (status, createdAt) index serves. An
 * uncharged claim from an earlier day resumed today is not counted, so it can sell a second one
 * that day. Upgrade by stamping the charge day on the claim if that is ever seen.
 */
export function countDailyBlueClaims(
  db: Prisma.TransactionClient,
  {
    userId,
    kind,
    exceptTransactionId,
  }: { userId: number; kind: 'blueBox' | 'blueItem'; exceptTransactionId?: string }
) {
  const dayStart = startOfDay(new Date(), { utc: true });
  return db.cosmeticShopPurchaseClaim.count({
    where: {
      status: { in: [CLAIM.pending, CLAIM.paid, CLAIM.refunding] },
      createdAt: { gte: dayStart },
      transactionId: {
        startsWith: shopPurchaseUserPrefix(kind, userId),
        ...(exceptTransactionId ? { not: exceptTransactionId } : {}),
      },
    },
  });
}

/** The start every charge prefix of this buyer's purchases of this kind shares. */
export const shopPurchaseUserPrefix = (kind: ShopPurchaseKind, userId: number) =>
  `${PURCHASE_PREFIX[kind]}-${userId}-`;

/**
 * The charge prefix for one purchase intent. With the buyer's key it is the
 * same on every retry, which is what lets a retry find its claim.
 */
export function shopPurchaseTransactionId(
  kind: ShopPurchaseKind,
  userId: number,
  shopItemId: number,
  idempotencyKey: string | undefined
) {
  return `${shopPurchaseUserPrefix(kind, userId)}${shopItemId}-${idempotencyKey ?? randomUUID()}`;
}

/** The claim an earlier request with this key made, if any. */
export async function findShopPurchaseClaim(
  transactionId: string,
  db: Prisma.TransactionClient = dbWrite
): Promise<ExistingShopPurchaseClaim | null> {
  return db.cosmeticShopPurchaseClaim.findUnique({
    where: { transactionId },
    select: { userId: true, shopItemId: true, amount: true, status: true },
  });
}

export type ShopPurchaseStart = {
  transactionId: string;
  /** The claim an earlier request with this key made, pending if present. */
  existingClaim: ExistingShopPurchaseClaim | null;
  /** The charge context of that pending claim, for runPurchaseChecks. */
  pendingClaim: ShopChargeContext | null;
  /**
   * Whether money may have moved under the pending claim. Only then does it
   * stand in for today's stock, sale window and price: a claim with nothing
   * charged under it vouches for nothing, however long it has been pending.
   */
  chargedBefore: boolean;
};

/**
 * The start of every shop purchase: its charge prefix, and the claim an earlier
 * request with the same key left, read before any of the purchase's checks. A
 * settled claim is answered here. `amount` is today's price, for the context of
 * that answer.
 */
export async function beginShopPurchase({
  kind,
  userId,
  shopItemId,
  idempotencyKey,
  amount,
}: {
  kind: ShopPurchaseKind;
  userId: number;
  shopItemId: number;
  idempotencyKey: string | undefined;
  amount: number;
}): Promise<ShopPurchaseStart> {
  const transactionId = shopPurchaseTransactionId(kind, userId, shopItemId, idempotencyKey);
  const existingClaim = idempotencyKey ? await findShopPurchaseClaim(transactionId) : null;
  assertClaimUnsettled({ userId, shopItemId, transactionId, amount }, existingClaim);
  if (!existingClaim)
    return { transactionId, existingClaim, pendingClaim: null, chargedBefore: false };

  const pendingClaim = { userId, shopItemId, transactionId, amount: existingClaim.amount };
  let legs: unknown[];
  try {
    legs = await getMultiAccountTransactionsByPrefix(transactionId);
  } catch (error) {
    throw purchaseStateUnknown({ ...pendingClaim, error }, 'ledger read failed on resume');
  }
  return { transactionId, existingClaim, pendingClaim, chargedBefore: legs.length > 0 };
}

/**
 * Throws the answer for a key whose claim is settled, so it is given before any
 * of the purchase's checks: a buyer whose purchase completed is told so even if
 * the item has since sold out. Returns for a pending claim, or none.
 */
export function assertClaimUnsettled(
  context: ShopChargeContext,
  existing: ExistingShopPurchaseClaim | null
) {
  if (!existing) return;
  // The prefix names the buyer and the item, so this is not reachable through a
  // client key. Refused rather than charged under someone else's claim.
  if (existing.userId !== context.userId || existing.shopItemId !== context.shopItemId)
    throw throwBadRequestError('This purchase is not available');

  switch (existing.status) {
    case CLAIM.pending:
      return;
    case CLAIM.paid:
      throw throwBadRequestError(PURCHASE_ALREADY_COMPLETED_MESSAGE);
    case CLAIM.refunded:
      throw throwBadRequestError('This purchase was refunded. Start a new purchase to buy it.');
    default:
      // `refunding`: whether the money came back is not known, so neither
      // "nothing was charged" nor a new charge is safe.
      throw purchaseStateUnknown(
        { ...context, amount: existing.amount },
        `retry of a ${existing.status} claim`
      );
  }
}

/**
 * Refuses a purchase whose amount due is not the one its buyer confirmed: the claim's own amount
 * when resuming one, else the number on the button they pressed. Call before the claim is written,
 * so a stale price leaves nothing behind for a retry to resume.
 */
export function assertConfirmedPrice({
  existingClaim,
  expectedAmount,
  amountDue,
}: {
  existingClaim: ExistingShopPurchaseClaim | null;
  expectedAmount: number | undefined;
  amountDue: number;
}) {
  const confirmed = existingClaim ? existingClaim.amount : expectedAmount;
  if (confirmed !== undefined && confirmed !== amountDue)
    throw throwBadRequestError(
      `The price changed to ${amountDue} Buzz. Check the new price and try again.`
    );
}

/**
 * The purchase's own checks, for a request that may be resuming a pending
 * claim. A refusal is then answered as state unknown rather than a 4xx: the
 * earlier attempt may have charged, and a 4xx tells the client to drop the key
 * that would find that charge.
 */
export async function runPurchaseChecks<T>(
  pending: ShopChargeContext | null,
  checks: () => Promise<T>
): Promise<T> {
  if (!pending) return checks();
  try {
    return await checks();
  } catch (error) {
    throw purchaseStateUnknown({ ...pending, error }, 'refused while a claim is pending');
  }
}

/**
 * Resumes a pending claim at the amount it claimed. When money moved under it,
 * the checks a new purchase makes against today's state (stock, sale window,
 * today's price) were made by the request that created the claim; refused now,
 * a retry would be told nothing was charged when it was. Without a charge the
 * caller runs them again (see beginShopPurchase).
 *
 * `expectedAmount` is the price this request's buyer confirmed. The claim's
 * amount was confirmed by the request that wrote it and is never changed, so a
 * different one is not charged: this request's buyer never agreed to it.
 */
export async function resumeShopPurchase(
  context: ShopChargeContext,
  existing: ExistingShopPurchaseClaim,
  expectedAmount?: number,
  db: Prisma.TransactionClient = dbWrite
): Promise<ShopPurchaseClaim> {
  assertClaimUnsettled(context, existing);
  const { transactionId } = context;
  const claimed = { ...context, amount: existing.amount };

  // Unknown, not a refusal: the claim may already be charged.
  if (expectedAmount !== undefined && expectedAmount !== existing.amount)
    throw purchaseStateUnknown(claimed, 'expected amount differs from the claim');

  // Counted so the request that created the claim cannot release it on a
  // decline while this one may be charging under it (see releaseClaim).
  // `amount`: the claim read earlier, not one released and recreated since at another amount.
  const { count } = await db.cosmeticShopPurchaseClaim.updateMany({
    where: { transactionId, status: CLAIM.pending, amount: existing.amount },
    // `updatedAt` is the claim's last activity, which bounds how long it reserves stock
    // (countPendingShopPurchaseClaims).
    data: { attempts: { increment: 1 }, updatedAt: new Date() },
  });
  // Settled or released since the read: nothing is charged from here, and
  // the next retry reads the settled status.
  if (count !== 1) throw purchaseStateUnknown(claimed, 'claim changed on resume');
  return { transactionId, amount: existing.amount, resumed: true };
}

/**
 * Claims `transactionId` for a new purchase before it is charged, at
 * `context.amount`, which the caller has already checked against what the buyer
 * confirmed. If another request with this key claimed it first, that claim is
 * resumed instead, and `expectedAmount` is checked against it.
 */
export async function claimShopPurchase(
  context: ShopChargeContext,
  expectedAmount?: number
): Promise<ShopPurchaseClaim> {
  const { transactionId, userId, shopItemId, amount } = context;
  try {
    await dbWrite.cosmeticShopPurchaseClaim.create({
      data: { transactionId, userId, shopItemId, amount, status: CLAIM.pending },
    });
    return { transactionId, amount, resumed: false };
  } catch (error) {
    if (!isPrismaUniqueViolation(error)) throw error;
  }

  const existing = await findShopPurchaseClaim(transactionId);
  // Deleted between the insert and this read: another attempt under this key
  // was declined, so nothing is charged under it.
  if (!existing) throw throwBadRequestError('This purchase could not be started. Try again.');
  return resumeShopPurchase(context, existing, expectedAmount);
}

/**
 * claimShopPurchase for a purchase kind whose claims are only ever written inside a transaction
 * holding the buyer's `lockItemHolder` (claimUnderItemHolderLock). Under that lock nothing else
 * can create a claim with this prefix, so the caller's read of it (`existing`, under the lock) decides between
 * creating and resuming, and no unique violation can abort its transaction. The claim commits with
 * the caller's checks, on the caller's connection: a claim written on a second pooled connection
 * while waiters hold the rest can stall the pool.
 */
export async function claimShopPurchaseUnderLock(
  tx: Prisma.TransactionClient,
  context: ShopChargeContext,
  existing: ExistingShopPurchaseClaim | null,
  expectedAmount?: number
): Promise<ShopPurchaseClaim> {
  const { transactionId, userId, shopItemId, amount } = context;
  if (existing) return resumeShopPurchase(context, existing, expectedAmount, tx);
  await tx.cosmeticShopPurchaseClaim.create({
    data: { transactionId, userId, shopItemId, amount, status: CLAIM.pending },
  });
  return { transactionId, amount, resumed: false };
}

/**
 * The claim for a purchase kind whose claims are only written under the buyer's `lockItemHolder`
 * (mystery boxes, daily Blue ornaments). `checks` run under the lock unless money already moved
 * under this key or a same-key request claimed first, and commit with the claim before the lock is
 * released, so a competing purchase waiting on the lock counts it.
 */
export async function claimUnderItemHolderLock(
  { transactionId, existingClaim, pendingClaim, chargedBefore }: ShopPurchaseStart,
  {
    userId,
    context,
    expectedAmount,
    checks,
  }: {
    userId: number;
    context: ShopChargeContext;
    expectedAmount?: number;
    checks: (tx: Prisma.TransactionClient) => Promise<void>;
  }
): Promise<ShopPurchaseClaim> {
  return dbWrite
    .$transaction(async (tx) => {
      await lockItemHolder(tx, userId);
      // A request with the same key that claimed while this one was on its way here: its purchase
      // was checked when it claimed, and resuming it answers 'already completed' once it is paid.
      const sameKeyClaim = existingClaim ? null : await findShopPurchaseClaim(transactionId, tx);
      if (!chargedBefore && !sameKeyClaim) await runPurchaseChecks(pendingClaim, () => checks(tx));
      return claimShopPurchaseUnderLock(tx, context, existingClaim ?? sameKeyClaim, expectedAmount);
    })
    .catch((error) => {
      // Rolled back before the charge, so trying again is safe.
      if (isPrismaLockTimeout(error)) throw throwRateLimitError(ITEM_HOLDER_BUSY_MESSAGE, error);
      throw error;
    });
}

/**
 * A user's unsettled claims on any of these listings active since `since` (created or resumed),
 * other than `exceptTransactionId`. Nothing expires a claim whose charge outcome was never known, so
 * a caller reserving stock against pending claims bounds them by last activity, or one stuck claim
 * reserves forever. Not by creation: a claim resumed just now is being charged now.
 */
export function countPendingShopPurchaseClaims(
  db: Prisma.TransactionClient,
  {
    userId,
    shopItemIds,
    exceptTransactionId,
    since,
  }: { userId: number; shopItemIds: number[]; exceptTransactionId: string; since: Date }
) {
  return db.cosmeticShopPurchaseClaim.count({
    where: {
      userId,
      status: CLAIM.pending,
      shopItemId: { in: shopItemIds },
      transactionId: { not: exceptTransactionId },
      updatedAt: { gte: since },
    },
  });
}

// The buzz client retries every failure by default, including ones where the
// first attempt may have landed. Its resend would then come back as this
// request's own duplicate. Only a failure that never reached the ledger is
// retried.
export const chargeRetryOptions = { shouldRetry: isSafeToRetry };

// A refund is sent once. The client may resend it only when the connection
// never opened (nothing reached the ledger); each attempt has a deadline, since
// a purchase request waits on this before it answers.
export const refundCallOptions = { retries: 1, shouldRetry: isSafeToRetry, timeoutMs: 10_000 };

type Charge = {
  transactionIds: { duplicate?: boolean; amount: number }[];
  transactionCount: number;
};

// A ledger 4xx that created nothing. 408 and 409 are not: the first may have
// landed, the second means the id is taken.
const isDecline = (status: number | undefined) =>
  status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 409;

export async function chargeForShopPurchase<T extends Charge>(
  charge: () => Promise<T>,
  context: ShopChargeContext,
  claim: ShopPurchaseClaim
): Promise<T> {
  let result: T;
  try {
    result = await charge();
  } catch (error) {
    const status = getBuzzApiStatus(error);
    if (status === 409)
      throw purchaseStateUnknown({ ...context, error }, 'ledger reported the id as taken');
    // Only a claim no other request has resumed is released: see releaseClaim.
    // One that stays is another attempt's to settle, and that attempt may have
    // charged, so this decline is not an answer for the key.
    if (isDecline(status) && !(await releaseClaim(context)))
      throw await answerFromClaim({ ...context, error }, 'declined while the claim is');
    throw error;
  }

  const duplicates = result.transactionIds.filter((leg) => leg.duplicate === true);
  if (!duplicates.length) return result;

  // Only an earlier attempt of this same pending claim may have charged under
  // this prefix, so a replay of it is that attempt's money. A claim made by this
  // request has no earlier attempt to own them, and a mix of new and duplicate
  // legs moved some money now, which a prefix refund would reverse along with
  // the earlier legs.
  const coversClaim =
    duplicates.length === result.transactionIds.length &&
    duplicates.reduce((sum, leg) => sum + leg.amount, 0) >= context.amount;
  if (claim.resumed && coversClaim) return result;
  throw purchaseStateUnknown(context, 'ledger returned duplicate legs');
}

/** False when the claim stays because another request resumed it or settled it. */
async function releaseClaim(context: ShopChargeContext) {
  try {
    // `attempts: 1`: a request that resumed this claim may have charged under it
    // before this one was declined, and its charge needs the claim to settle.
    const { count } = await dbWrite.cosmeticShopPurchaseClaim.deleteMany({
      where: { transactionId: context.transactionId, status: CLAIM.pending, attempts: 1 },
    });
    return count === 1;
  } catch (error) {
    // Left pending, a retry resumes it and the ledger declines again; nothing
    // is lost by not deleting it.
    logToAxiom({
      type: 'error',
      name: 'shop-purchase-claim',
      message: 'Failed to release a declined claim',
      ...context,
      error: error instanceof Error ? error.message : error,
    });
    return true;
  }
}

/**
 * Thrown inside a grant transaction whose claim another attempt already settled.
 * It rolls the grant back and reaches the caller's refund path, where
 * refundClaimedCharge finds the claim not pending and answers without refunding.
 */
class ShopPurchaseClaimSettledError extends Error {
  constructor() {
    super('shop purchase claim is no longer pending');
  }
}

/**
 * Marks the claim paid. Call before any grant write. Where the claim was made
 * under lockItemHolder (claimUnderItemHolderLock), take that lock first: the
 * reverse order can deadlock. The row lock taken here is what makes a
 * concurrent grant of the same claim wait, then find it settled and roll back.
 */
export async function markClaimPaid(tx: Prisma.TransactionClient, transactionId: string) {
  const { count } = await tx.cosmeticShopPurchaseClaim.updateMany({
    where: { transactionId, status: CLAIM.pending },
    data: { status: CLAIM.paid },
  });
  if (count !== 1) throw new ShopPurchaseClaimSettledError();
}

/**
 * The answer for an attempt whose claim another attempt holds or settled first
 * (a decline it could not release, a refund it could not mark): granted means
 * the buyer has it; anything else is that attempt's to finish.
 */
async function answerFromClaim(context: ShopChargeContext & { error?: unknown }, reason: string) {
  const claim = await findShopPurchaseClaim(context.transactionId);
  if (claim?.status === CLAIM.paid) return throwBadRequestError(PURCHASE_ALREADY_COMPLETED_MESSAGE);
  return purchaseStateUnknown(context, `${reason} ${claim?.status ?? 'missing'}`);
}

/**
 * Reverses a claimed charge after a failed grant. Resolves only when the ledger
 * reports the whole amount back, so the caller may answer with a refusal.
 *
 * The claim is marked `refunding` BEFORE the refund is sent. A refund that lands
 * with its response lost must never leave the claim `pending`: a retry would
 * then read the reversed legs as its earlier attempt's charge and grant.
 */
export async function refundClaimedCharge(
  refund: () => Promise<{ totalRefunded: number } | null | undefined>,
  context: ShopChargeContext & { error?: unknown }
) {
  let marked: number;
  try {
    ({ count: marked } = await dbWrite.cosmeticShopPurchaseClaim.updateMany({
      where: { transactionId: context.transactionId, status: CLAIM.pending },
      data: { status: CLAIM.refunding },
    }));
  } catch (markError) {
    throw purchaseStateUnknown(
      { ...context, refundError: markError },
      'claim not marked refunding'
    );
  }
  // Another attempt of this claim settled it: the charge is theirs.
  if (marked !== 1) throw await answerFromClaim(context, 'claim settled elsewhere as');

  await refundShopCharge(refund, context);

  try {
    await dbWrite.cosmeticShopPurchaseClaim.update({
      where: { transactionId: context.transactionId },
      data: { status: CLAIM.refunded },
    });
  } catch (error) {
    // The money is back. Left `refunding`, a retry is answered "unknown" rather
    // than charged, and reconciliation finds the refunded charge.
    logToAxiom({
      type: 'error',
      name: 'shop-purchase-claim',
      message: 'Refunded, but the claim was not marked refunded',
      ...context,
      error: error instanceof Error ? error.message : error,
    });
  }
}

/**
 * Reverses this request's charge. Resolves only when the ledger reports the
 * whole amount back. Every other outcome (an error of any kind, a 409, a short
 * or missing total) is "state unknown": the refund is not resent from here, and
 * the purchase is left to reconciliation through the logged event.
 */
export async function refundShopCharge(
  refund: () => Promise<{ totalRefunded: number } | null | undefined>,
  context: ShopChargeContext & { error?: unknown }
) {
  let refunded: { totalRefunded: number } | null | undefined;
  try {
    refunded = await refund();
  } catch (refundError) {
    throw purchaseStateUnknown({ ...context, refundError }, 'refund failed');
  }
  // Not `<`: a missing total must never read as covered.
  if (!refunded || !(refunded.totalRefunded >= context.amount))
    throw purchaseStateUnknown(context, 'refund did not cover the charge');
}
