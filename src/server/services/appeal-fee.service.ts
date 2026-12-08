import type { Prisma } from '@prisma/client';
import { TRPCError } from '@trpc/server';
import {
  createMultiAccountBuzzTransaction,
  refundMultiAccountTransaction,
} from '~/server/services/buzz.service';
import { TransactionType, type BuzzSpendType } from '~/shared/constants/buzz.constants';

/** The fee for an appeal past the free ones, and for a minor-flag review request past the free ones. */
export const APPEAL_FEE = 100;

/** Every appeal fee's external id starts with this, so a refund by prefix can tell it apart. */
export const isAppealPrefix = (prefix: string) => prefix.startsWith('appeal-');

/**
 * Charges the appeal fee once for a client key, then records it once, under the key's lock: the
 * keyed charge path (`chargeByPrefix`, then `recordKeyedCharge`). A retry with the same key reuses
 * the charge and, once recorded, returns the first record. A record that fails refunds the charge
 * (up to `refundAttempts` times) and throws `recordFailed(error)`.
 */
export async function chargeAndRecordAppealFee<T>({
  prefix,
  userId,
  buzzType,
  description,
  findRecorded,
  record,
  recordFailed,
  refundAttempts,
}: {
  prefix: string;
  userId: number;
  buzzType: BuzzSpendType;
  /** The charge's description; the refund's is "Refund " plus it, lowercased first letter. */
  description: string;
  findRecorded: (tx: Prisma.TransactionClient) => Promise<T | null | undefined>;
  record: (tx: Prisma.TransactionClient) => Promise<T>;
  recordFailed?: (error: unknown) => unknown;
  refundAttempts?: number;
}): Promise<T> {
  // Imported here, not at the top: report.service is in the image.service import cycle, and a
  // static import pulls these into it.
  const { chargeByPrefix, prefixWasRefunded } = await import('~/server/services/buzz-keyed-charge');
  const { CHARGE_LOCKED_READ, CHARGE_LOCKED_REFUND, recordKeyedCharge } = await import(
    '~/server/services/buzz-charge-lock'
  );
  const feeContext = { userId, amount: APPEAL_FEE };
  await chargeByPrefix(prefix, feeContext, {
    reusable: true,
    expected: {
      amount: APPEAL_FEE,
      fromAccountId: userId,
      fromAccountTypes: [buzzType],
      toAccountId: 0,
      type: TransactionType.Appeal,
    },
    charge: () =>
      createMultiAccountBuzzTransaction({
        amount: APPEAL_FEE,
        fromAccountId: userId,
        toAccountId: 0,
        type: TransactionType.Appeal,
        fromAccountTypes: [buzzType],
        description,
        externalTransactionIdPrefix: prefix,
      }),
    declined: () =>
      new TRPCError({
        code: 'BAD_REQUEST',
        message: 'There was an error creating the appeal transaction.',
      }),
  });
  return recordKeyedCharge(prefix, feeContext, {
    findRecorded,
    isRefunded: () => prefixWasRefunded(prefix, feeContext, CHARGE_LOCKED_READ),
    record,
    refund: () =>
      refundMultiAccountTransaction(
        { externalTransactionIdPrefix: prefix, description: `Refund ${lowerFirst(description)}` },
        CHARGE_LOCKED_REFUND
      ),
    recordFailed,
    refundAttempts,
  });
}

/**
 * Refunds a recorded appeal-prefixed fee once. Under the fee's key lock, and only when the ledger
 * shows no refund under the prefix yet, so two callers (or a retry after a crash between the refund
 * and the caller's own marker) never refund it twice. `refunded: false` means it already was.
 */
export async function refundAppealFeeOnce({
  prefix,
  userId,
  description,
}: {
  prefix: string;
  userId: number;
  description: string;
}): Promise<{ refunded: boolean }> {
  const { prefixWasRefunded } = await import('~/server/services/buzz-keyed-charge');
  const { CHARGE_LOCKED_READ, CHARGE_LOCKED_REFUND, withChargeKeyLock } = await import(
    '~/server/services/buzz-charge-lock'
  );
  const feeContext = { userId, amount: APPEAL_FEE };
  return withChargeKeyLock(prefix, feeContext, async () => {
    if (await prefixWasRefunded(prefix, feeContext, CHARGE_LOCKED_READ)) return { refunded: false };
    await refundMultiAccountTransaction(
      { externalTransactionIdPrefix: prefix, description },
      CHARGE_LOCKED_REFUND
    );
    return { refunded: true };
  });
}

const lowerFirst = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);
