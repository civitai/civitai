import * as z from 'zod';
import { preprocessAccountType } from '~/server/schema/buzz.schema';
import { buzzBankTypes } from '~/shared/constants/buzz.constants';
import { MIN_WITHDRAWAL_AMOUNT } from '~/shared/constants/creator-program.constants';
import { CashWithdrawalStatus } from '~/shared/utils/prisma/enums';

export type BankBuzzInput = z.infer<typeof bankBuzzSchema>;
export const bankBuzzSchema = z.object({
  // No static .min(): the floor depends on what is left to bank (`getMinBankAmount`), checked in bankBuzz.
  amount: z.number().int().positive(),
  accountType: z.preprocess(preprocessAccountType, z.enum(buzzBankTypes).default('yellow')),
  // Minted by the client once per deposit and resent on its retries: the deposit's ledger id
  // derives from it, so a retry after an unanswered deposit cannot bank again. Optional for
  // clients from before keys, which get a new id per call as before.
  idempotencyKey: z.string().uuid().optional(),
});

export type WithdrawCashInput = z.infer<typeof withdrawCashSchema>;
export const withdrawCashSchema = z.object({
  amount: z.number().min(MIN_WITHDRAWAL_AMOUNT),
  // As for a deposit: one key per withdrawal, so a retry cannot burn the cash twice.
  idempotencyKey: z.string().uuid().optional(),
});

export type CashWithdrawalMetadataSchema = z.infer<typeof cashWithdrawalMetadataSchema>;
export const cashWithdrawalMetadataSchema = z
  .object({
    paymentBatchId: z.string().optional(),
    paymentRefCode: z.string().optional(),
    paidAmount: z.number().optional(),
  })
  .passthrough();

export type UpdateCashWithdrawalSchema = z.infer<typeof updateCashWithdrawalSchema>;
export const updateCashWithdrawalSchema = z.object({
  withdrawalId: z.string(),
  status: z.enum(CashWithdrawalStatus),
  note: z.string().optional(),
  metadata: cashWithdrawalMetadataSchema.optional(),
  fees: z.number().optional(),
});

export type CompensationPoolInput = z.infer<typeof compensationPoolInputSchema>;
export const compensationPoolInputSchema = z.object({
  month: z.date().optional(),
});

export type GetCashTransactionsInput = z.infer<typeof getCashTransactionsSchema>;
export const getCashTransactionsSchema = z.object({
  userId: z.number().int().positive(),
  accountType: z.enum(['cashPending', 'cashSettled']),
  cursor: z.date().optional(),
  limit: z.number().int().min(1).max(100).default(50),
});

export type ModCashAdjustmentInput = z.infer<typeof modCashAdjustmentSchema>;
export const modCashAdjustmentSchema = z.object({
  userId: z.number().int().positive(),
  amount: z.number().int().positive().max(10_000_000, 'Amount cannot exceed $100,000'),
  accountType: z.enum(['cashPending', 'cashSettled']),
  direction: z.enum(['grant', 'deduct']),
  note: z.string().min(1, 'A reason/note is required'),
});
