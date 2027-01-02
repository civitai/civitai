import { createHash } from 'crypto';
import { getTRPCErrorFromUnknown } from '@trpc/server';
import { notCommerciallyAvailableMessage, stopsCreatorEarnings } from '~/server/common/constants';
import dayjs from '~/shared/utils/dayjs';
import { NotificationCategory } from '~/server/common/enums';
import type { ProtectedContext } from '~/server/createContext';
import { dbWrite } from '~/server/db/client';
import { dailyBoostReward } from '~/server/rewards/active/dailyBoost.reward';
import type {
  CompleteStripeBuzzPurchaseTransactionInput,
  GetBuzzAccountSchema,
  GetBuzzAccountTransactionsSchema,
  GetDailyBuzzCompensationInput,
  GetTransactionsReportSchema,
  GetUserBuzzTransactionsMultiSchema,
  GetUserBuzzTransactionsSchema,
  PreviewMultiAccountTransactionInput,
  UserBuzzTransactionInputSchema,
} from '~/server/schema/buzz.schema';
import { TransactionType } from '~/shared/constants/buzz.constants';
import {
  completeStripeBuzzTransaction,
  createBuzzTransactionMany,
  getDailyCompensationRewardByUser,
  getMultipliersForUser,
  getTransactionByExternalId,
  getTransactionsReport,
  getUserBuzzAccount,
  getUserBuzzTransactions,
  getUserBuzzTransactionsMulti,
  previewMultiAccountTransaction,
  upsertBuzzTip,
} from '~/server/services/buzz.service';
import { chargeWasDeclined, paymentOutcomeUnknown } from '~/server/services/buzz-keyed-charge';
import { isBoughtBuzzBankable } from '~/server/services/creator-program.service';
import { getEntityCollaborators } from '~/server/services/entity-collaborator.service';
import { logToAxiom } from '~/server/logging/client';
import { claimTipIdempotency } from '~/server/utils/block-tip-rate-limit';
import { createNotification } from '~/server/services/notification.service';
import { amIBlockedByUser } from '~/server/services/user.service';
import { updateEntityMetric } from '~/server/utils/metric-helpers';
import { Availability, EntityType, ModelStatus } from '~/shared/utils/prisma/enums';
import { isDefined } from '~/utils/type-guards';
import {
  handleLogError,
  throwBadRequestError,
  throwInsufficientFundsError,
} from '../utils/errorHandling';
import { DEFAULT_PAGE_SIZE } from '../utils/pagination-helpers';
import { memorializedAmong } from '~/server/services/memorial.service';

export function getUserAccountHandler({ ctx }: { ctx: ProtectedContext }) {
  try {
    return getUserBuzzAccount({ accountId: ctx.user.id });
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}

export async function getBuzzAccountHandler({
  input,
  ctx,
}: {
  input: GetBuzzAccountSchema;
  ctx: ProtectedContext;
}) {
  try {
    input.accountId = ctx.user.id;

    return getUserBuzzAccount({ ...input });
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}

export async function getUserTransactionsHandler({
  input,
  ctx,
}: {
  input: GetUserBuzzTransactionsSchema;
  ctx: ProtectedContext;
}) {
  try {
    input.limit ??= DEFAULT_PAGE_SIZE;

    const result = await getUserBuzzTransactions({ ...input, accountId: ctx.user.id });
    return result;
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}

export async function getUserTransactionsMultiHandler({
  input,
  ctx,
}: {
  input: GetUserBuzzTransactionsMultiSchema;
  ctx: ProtectedContext;
}) {
  try {
    return await getUserBuzzTransactionsMulti({
      ...input,
      limit: input.limit ?? DEFAULT_PAGE_SIZE,
      accountId: ctx.user.id,
      boughtBankable: isBoughtBuzzBankable(),
    });
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}

export function completeStripeBuzzPurchaseHandler({
  input,
  ctx,
}: {
  input: CompleteStripeBuzzPurchaseTransactionInput;
  ctx: ProtectedContext;
}) {
  try {
    const { id } = ctx.user;

    return completeStripeBuzzTransaction({ ...input, userId: id });
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}

export async function createBuzzTipTransactionHandler({
  input,
  ctx,
  idempotencyKey,
}: {
  input: UserBuzzTransactionInputSchema;
  ctx: ProtectedContext;
  /**
   * OPTIONAL client idempotency key (App Blocks tip endpoint, audit 🟡-1). When
   * present, the tip's `externalTransactionId` is DERIVED from it deterministically
   * (`block-tip:${fromUserId}:${idempotencyKey}-${toAccountId}`) instead of a fresh
   * `crypto.randomUUID()`, so the Buzz ledger's own idempotency (a duplicate
   * `externalTransactionId` is a benign "money already moved" conflict) becomes the
   * AUTHORITATIVE dedup: a retry after the Redis sentinel has expired (a crash
   * between charge and `finalizeTipIdempotency`) collides on the ledger = money
   * moves once. Absent → today's per-call `crypto.randomUUID()` behavior (no ledger dedup),
   * byte-identical for the on-site tip path which never passes this.
   */
  idempotencyKey?: string;
}) {
  try {
    const { id: fromAccountId } = ctx.user;
    // The on-site tip form's key travels in the input; the App Blocks endpoint passes its own.
    const { idempotencyKey: inputKey, ...tipInput } = input;
    if (input.fromAccountType !== input.toAccountType) {
      throw throwBadRequestError('You cannot tip Buzz between different account types');
    }

    if (fromAccountId === input.toAccountId)
      throw throwBadRequestError('You cannot send Buzz to the same account');

    if (input.toAccountId === -1) {
      throw throwBadRequestError('You cannot send Buzz to the system account');
    }

    let accountCreatedAt = ctx.user?.createdAt ? new Date(ctx.user.createdAt) : undefined;
    if (!accountCreatedAt) {
      const user = await dbWrite.user.findUnique({
        where: { id: fromAccountId },
        select: { createdAt: true },
      });
      accountCreatedAt = user?.createdAt;
    }
    if (!accountCreatedAt || accountCreatedAt > dayjs().subtract(1, 'day').toDate()) {
      throw throwBadRequestError('You cannot send Buzz until you have been a member for 24 hours');
    }

    const blocked = await amIBlockedByUser({
      userId: fromAccountId,
      targetUserId: input.toAccountId,
      // A write path: confirm a cache "not blocked" on the primary.
      confirmOnPrimary: true,
    });
    if (blocked) {
      throw throwBadRequestError('You cannot send Buzz to a user that has blocked you');
    }

    const { entityType, entityId } = input;
    if (entityType === 'Model' && entityId) {
      const allVersions = await dbWrite.modelVersion.findMany({
        where: { modelId: entityId },
        select: { baseModel: true, status: true, availability: true },
      });
      const publicVersions = allVersions.filter(
        (v) => v.status === ModelStatus.Published && v.availability !== Availability.Private
      );
      // A model is tipped as a whole, so it's refused only when no version can earn. Hidden versions
      // count only when none are public, so a hidden draft can't unlock a public non-commercial model.
      const versions = publicVersions.length ? publicVersions : allVersions;
      if (versions.length > 0 && versions.every((v) => stopsCreatorEarnings(v.baseModel)))
        throw throwBadRequestError(notCommerciallyAvailableMessage(versions[0].baseModel));
    }
    let targetUserIds: number[] = input.toAccountId ? [input.toAccountId] : [];

    if ((entityType === 'Post' || entityType === 'Image') && entityId) {
      // May have contributros, check this...
      const collaboratorEntityType = EntityType.Post; // For the time being, only this is supported.
      let image: { postId: number | null; poi: boolean } | null = null;
      if (entityType === 'Image') {
        // primary: a check guarding a write; a just-flagged POI image must not be tippable.
        image = await dbWrite.image.findUnique({
          where: { id: entityId },
          select: { postId: true, poi: true },
        });
      }
      // Same rule as the image reaction bars, which hide the tip on a POI image.
      if (image?.poi) throw throwBadRequestError('This image cannot receive tips');
      const collaboratorEntityId = entityType === 'Post' ? entityId : image?.postId;

      if (collaboratorEntityId && collaboratorEntityType) {
        const collaborators = await getEntityCollaborators({
          entityId: collaboratorEntityId,
          entityType: collaboratorEntityType,
        });

        const collaboratorIds = collaborators.map((c) => c.user.id);

        targetUserIds = [...new Set([...targetUserIds, ...collaboratorIds])].filter(isDefined);
      }
    }

    if (targetUserIds.length === 0) {
      throw throwBadRequestError('No valid target users found');
    }

    if (targetUserIds.includes(fromAccountId)) {
      throw throwBadRequestError('You cannot send Buzz to the same account');
    }

    if (targetUserIds.length > 0) {
      // Confirm none of the target users are banned:
      const bannedUsers = await dbWrite.user.findMany({
        where: { id: { in: targetUserIds }, bannedAt: { not: null } },
        select: { id: true },
      });

      if (bannedUsers.length > 0) {
        throw throwBadRequestError('One or more target users are banned');
      }

      if ((await memorializedAmong(targetUserIds)).size)
        throw throwBadRequestError(
          'One or more target users are memorialized and cannot receive tips.'
        );
    }

    const amount = Math.floor(input.amount / targetUserIds.length);
    const finalAmount = amount * targetUserIds.length;

    if (input.amount <= 0) {
      throw throwBadRequestError('Amount must be greater than 0');
    }

    if (amount <= 0) {
      throw throwBadRequestError('Could not split the amount between users');
    }
    // The base of every transaction's `externalTransactionId` (`${sharedId}-${toAccountId}`).
    // With a client idempotency key, DERIVE it deterministically so a retry collides
    // on the ledger's unique constraint (money moves once — see the param doc). The
    // key is charset-restricted (`^[A-Za-z0-9_-]{1,64}$`) at the endpoint, and both
    // `fromUserId` and `toAccountId` are numeric, so `block-tip:${fromUserId}:${key}`
    // is delimiter-injective — no two distinct (user, key, target) triples collide.
    // The on-site key (`inputKey`) is a uuid (schema-checked) under its own `tip:` namespace, after
    // the numeric user id, so no user's id can name another's. The amount and entity that follow
    // only separate one user's tips under one key. No key → a new `crypto.randomUUID()` per call
    // (no dedup).
    const keyed = !!(idempotencyKey ?? inputKey);
    const sharedId = idempotencyKey
      ? `block-tip:${ctx.user.id}:${idempotencyKey}`
      : inputKey
      ? // The tip's content is part of the id, so a key reused for a different tip (another
        // amount or entity) is that tip, charged on its own, never an earlier one recovered.
        `tip:${ctx.user.id}:${inputKey}:${input.amount}:${entityType ?? ''}:${entityId ?? ''}`
      : `tip-${crypto.randomUUID()}-${entityType ?? ''}-${entityId ?? ''}-by-${ctx.user.id}`;
    const transactions = targetUserIds.map((toAccountId) => ({
      ...tipInput,
      fromAccountId: ctx.user.id,
      type: TransactionType.Tip,
      amount,
      details: {
        ...(input.details ?? {}),
        targetUserIds,
        originalAmount: input.amount,
        // sharedId is a way to group transactions that are related to each other like contributor ones.
        // This is not global by any means, but should let us know that these transactions are related.
        sharedId,
      },
      toAccountId,
      externalTransactionId: `${sharedId}-${toAccountId}`,
    }));

    // With a key, a leg already on the ledger moved on an earlier call. Buzz reports a replayed
    // leg in `transactions` (with the existing id) today and in `conflicts` once it stops
    // pre-checking duplicates, so the batch response alone cannot say which legs are new.
    // Looked up BEFORE the balance check: a leg that already moved spent the balance this check
    // reads, and refusing its retry as "insufficient funds" tells the client to start a new tip.
    //
    // Invariant: the tip record, notification and metric fire only for legs this call moved, and,
    // with a key, only from the request that wins the tip-record claim below.
    const alreadyMoved = new Set<string>();
    if (keyed) {
      const existing = await Promise.all(
        transactions.map((t) => getTransactionByExternalId(t.externalTransactionId))
      );
      transactions.forEach((t, i) => {
        if (existing[i]) alreadyMoved.add(t.externalTransactionId);
      });
    }

    // Confirm user funds for the legs still to move:
    const owed = finalAmount - alreadyMoved.size * amount;
    if (owed > 0) {
      const userAccount = await getUserBuzzAccount({
        accountId: fromAccountId,
        accountType: input.fromAccountType ?? 'yellow',
      });
      if ((userAccount[0]?.balance ?? 0) < owed) {
        throw throwInsufficientFundsError();
      }
    }

    // Now, create all transactions. With a key, a send whose outcome is unknown (timeout, reset,
    // 5xx) is resolved by resending it rather than reported as a failure the user retries.
    const data = await createBuzzTransactionMany(transactions).catch((error) => {
      if (!keyed) throw error;
      return resolveFailedTipBatch(transactions, alreadyMoved, error, ctx.user.id);
    });

    // ── LEDGER CONFLICT = MONEY ALREADY MOVED (audit 🔴-2) ───────────────────────
    // `createBuzzTransactionMany` returns `{ transactions, conflicts }`, and a
    // `conflict` is the ledger REJECTING a duplicate `externalTransactionId`: that
    // transaction debited NOTHING on this call because an earlier call already moved
    // the money. The three side effects below (`upsertBuzzTip`, the `tip-received`
    // notification — keyed by a fresh uuid so it has no dedup of its own — and the
    // Image Buzz metric) are all NON-idempotent, so firing them for a conflicted
    // transaction credits a SECOND tip for money that moved ONCE: a phantom tip.
    //
    // 🔴 This state is only REACHABLE because of the deterministic
    // `externalTransactionId` introduced alongside `idempotencyKey` — with the
    // legacy per-call `crypto.randomUUID()` id `conflicts` was always empty here, which is why
    // ignoring it was previously (accidentally) safe. Concretely: tip N to X on
    // image A with key K → wait past the 10-min Redis sentinel → same K, same
    // recipient, DIFFERENT entityId (the App Blocks `block-tip:` derivation ignores the entity;
    // the on-site `tip:` id includes it, so this case is the App Blocks endpoint's)
    // → byte-identical ledger id → conflict, zero Buzz moves, yet image B would get
    // +N Buzz, a BuzzTip row, and a 200.
    //
    // Matching is by `externalTransactionId` (what the batch endpoint reports as a
    // conflict), with a COUNT belt: if the ledger reported ZERO successes then
    // nothing moved on this call regardless of how the conflict identifiers are
    // shaped on the wire. Both signals agree on the full-replay case above; the belt
    // is what keeps the fail direction safe (never fire a side effect for money that
    // did not move) if the identifier shape ever changes.
    const conflictedIds = new Set([...data.conflicts, ...alreadyMoved]);
    const settled =
      data.transactions.length === 0
        ? []
        : transactions.filter((t) => !conflictedIds.has(t.externalTransactionId));
    // Buzz that did NOT move on this call because the ledger deduped it. 0 on every
    // non-conflicting tip → this whole block is inert for today's traffic.
    const dedupedAmount = (transactions.length - settled.length) * amount;
    const deduped = settled.length === 0 && dedupedAmount > 0;

    // One request per key writes the record (see the lookup above). The claim is the App Blocks
    // tip endpoint's Redis claim (claimTipIdempotency), under its own scope so it never collides
    // with the endpoint's claim for the same key.
    const mayRecord =
      settled.length > 0 && (!keyed || (await claimTipRecord(ctx.user.id, sharedId)));
    if (mayRecord) {
      if (entityType && entityId) {
        // TODO: We might wanna notify contributors, but hardly a priority right now imho.
        await upsertBuzzTip({
          ...settled[0],
          // The total that ACTUALLY moved on this call (a partially-deduped batch
          // must not record the conflicted legs again).
          amount: settled.length * amount,
          entityType: entityType as string,
          entityId: entityId as number,
        });
      } else {
        const toAccountId = settled[0].toAccountId;
        const description = settled[0].description;
        if (toAccountId !== 0) {
          const fromUser = await dbWrite.user.findUnique({
            where: { id: fromAccountId },
            select: { username: true },
          });

          await createNotification({
            type: 'tip-received',
            userId: toAccountId,
            category: NotificationCategory.Buzz,
            key: `tip-received:${crypto.randomUUID()}`,
            details: {
              amount: amount,
              user: fromUser?.username,
              fromUserId: fromAccountId,
              message: description,
              toAccountType: input.toAccountType,
            },
          });
        }
      }

      if (entityType === 'Image' && !!entityId) {
        await updateEntityMetric({
          ctx,
          entityType: 'Image',
          entityId,
          metricType: 'Buzz',
          // Only the Buzz that actually moved on this call.
          amount: settled.length * amount,
        });
      }
    }

    // `deduped` / `dedupedAmount` are ADDITIVE (the on-site tRPC caller ignores
    // them). The App Blocks tip endpoint reads `dedupedAmount` to refund the daily
    // tip-cap reservation it burned for Buzz that never moved — see tip.ts.
    return { ...data, deduped, dedupedAmount };
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}

/**
 * A keyed tip batch that failed. A failure that provably moved nothing is rethrown. Otherwise the
 * same batch is resent once: the ledger answers every leg it already holds as a conflict and moves
 * only the rest. Every leg accounted for (moved or conflicting), the batch landed and is reported
 * as this call's (its side effects then run once, here). A resend that fails, or that leaves a leg
 * unaccounted for (the ledger drops an insufficient-funds leg from both lists, and the first send
 * may still be committing it), is PAYMENT_OUTCOME_UNKNOWN_MESSAGE.
 */
export async function resolveFailedTipBatch(
  transactions: Parameters<typeof createBuzzTransactionMany>[0],
  alreadyMoved: Set<string>,
  error: unknown,
  userId: number
): Promise<{ transactions: string[]; conflicts: string[] }> {
  if (chargeWasDeclined(error)) throw error;
  const sent = transactions.filter((t) => !alreadyMoved.has(t.externalTransactionId));
  const context = { externalTransactionId: sent[0]?.externalTransactionId ?? '', userId };
  let resent: { transactions: string[]; conflicts: string[] };
  try {
    resent = await createBuzzTransactionMany(transactions);
  } catch (resendError) {
    throw paymentOutcomeUnknown(context, 'tip resend failed after unknown outcome', {
      error,
      resendError,
    });
  }
  if (
    sent.length === 0 ||
    resent.transactions.length + resent.conflicts.length < transactions.length
  )
    throw paymentOutcomeUnknown(context, 'tip legs unaccounted for after resend', { error });
  return { transactions: sent.map((t) => t.externalTransactionId), conflicts: [] };
}

/** The record claim's scope: no `:`, as claimTipIdempotency's key requires. */
const TIP_RECORD_CLAIM_SCOPE = 'tip-record';

/**
 * Whether this request writes the tip record for `sharedId`: the first claimant does; a claim held
 * by another request (in progress, for its 10-minute TTL) means that request recorded it.
 *
 * FAIL OPEN on a Redis error: the record is written. The worst case is a duplicate tip record,
 * notification and metric; the Buzz itself moved once either way (the ledger dedupes the legs).
 */
async function claimTipRecord(userId: number, sharedId: string) {
  try {
    // The key is a hash of the tip's id: hex, inside the claim's charset, and one per tip.
    const key = createHash('sha256').update(sharedId).digest('hex');
    const claim = await claimTipIdempotency(userId, TIP_RECORD_CLAIM_SCOPE, key, 'record');
    return claim.state === 'acquired';
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'tip-record-claim',
      message: 'tip record claim failed; recording anyway',
      userId,
      sharedId,
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
}

export async function getBuzzAccountTransactionsHandler({
  input,
  ctx,
}: {
  input: GetBuzzAccountTransactionsSchema;
  ctx: ProtectedContext;
}) {
  try {
    input.limit ??= DEFAULT_PAGE_SIZE;
    const result = await getUserBuzzTransactions({
      ...input,
      accountId: ctx.user.id,
      includeTipAttribution: true,
    });
    return result;
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}

export const getUserMultipliersHandler = async ({ ctx }: { ctx: ProtectedContext }) => {
  try {
    return getMultipliersForUser(ctx.user.id);
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
};

export const claimDailyBoostRewardHandler = async ({ ctx }: { ctx: ProtectedContext }) => {
  try {
    const { ip, user } = ctx;
    const { id: userId } = user;
    await dailyBoostReward.apply({ userId }, { ip });
  } catch (error) {
    const parsedError = getTRPCErrorFromUnknown(error);
    handleLogError(parsedError);
    throw parsedError;
  }
};

export function getDailyCompensationRewardHandler({
  input,
  ctx,
}: {
  input: GetDailyBuzzCompensationInput;
  ctx: ProtectedContext;
}) {
  if (!ctx.user.isModerator) input.userId = ctx.user.id;
  if (!input.userId) input.userId = ctx.user.id;

  try {
    return getDailyCompensationRewardByUser({ userId: ctx.user.id, ...input });
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}

export function getTransactionsReportHandler({
  input,
  ctx,
}: {
  input: GetTransactionsReportSchema;
  ctx: ProtectedContext;
}) {
  try {
    return getTransactionsReport({ ...input, userId: ctx.user.id });
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}

export function previewMultiAccountTransactionHandler({
  input,
  ctx,
}: {
  input: Omit<PreviewMultiAccountTransactionInput, 'fromAccountId'>;
  ctx: ProtectedContext;
}) {
  try {
    return previewMultiAccountTransaction({
      ...input,
      fromAccountId: ctx.user.id,
    });
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}
