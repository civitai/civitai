import { Prisma } from '@prisma/client';
import { dbWrite } from '~/server/db/client';
import type { CosmeticPurchaseMeta } from '~/server/schema/cosmetic-shop.schema';
import {
  createBuzzTransaction,
  getMultiAccountTransactionsByPrefix,
  getTransactionByExternalId,
} from '~/server/services/buzz.service';
import { refundExternalTransactionId } from '~/server/services/buzz-refund-id';
import { revokeCosmeticsFromUsers } from '~/server/services/cosmetic.service';
import { getBuzzApiStatus } from '~/server/utils/buzz-error';
import { withRetries } from '~/server/utils/errorHandling';
import type { BuzzSpendType } from '~/shared/constants/buzz.constants';
import { TransactionType } from '~/shared/constants/buzz.constants';
import { stickerListingWhere } from '~/server/services/sticker-listing';
import { STICKER_TOPUP_CLAIM_KEY } from '~/shared/utils/sticker-token';

/**
 * Refunds the sticker top-up uses a buyer still holds when the sticker is withdrawn. Spent uses stay
 * paid, and the creator gives back only the payout on the refunded uses.
 *
 * Top-ups have no purchase row: every top-up of one sticker merges into a single holding under
 * `STICKER_TOPUP_CLAIM_KEY`, and the charges live only on the ledger, under
 * `sticker-topup-<buyer>-<cosmetic>-<uuid>`. What is left on that holding is what is refunded.
 *
 * Each holding is frozen before money moves (no uses left, the unspent count stamped in `data`), then
 * given a plan of exact ledger legs, also stamped, so a retry pays what the first run decided. Every
 * leg has its own external id and is sent at most once. The holding is deleted once the buyer's legs
 * have landed; a stamped holding still present is owed.
 */

/**
 * The top-up claim key as a SQL literal, not a bound parameter: the partial index on top-up
 * holdings can serve a query only when the planner sees the literal its predicate names.
 */
export const TOPUP_CLAIM_KEY_SQL = Prisma.raw(`'${STICKER_TOPUP_CLAIM_KEY}'`);

const MONEY_RETRIES = 3;
const MONEY_RETRY_DELAY_MS = 1000;
const REFUND_ID_PREFIX = 'sticker-topup-refund:';
/**
 * How long a top-up charge is left to settle before it is planned. One bought as the sticker was
 * withdrawn may still be posting its payout, or about to have its grant refused by the freeze and
 * be refunded whole; planning it then would price uses against a charge that is still moving.
 */
const TOPUP_SETTLE_MS = 5 * 60 * 1000;

/** The item's `withdrawnRefund` marker: who started the refund, why, and whether payouts reverse. */
export type TopUpRefundTerms = NonNullable<CosmeticPurchaseMeta['withdrawnRefund']>;

/** A takedown refunds as a rejection does, whatever the terms said: buyer first, payouts reversed. */
export const asTakedownTerms = <T extends Omit<TopUpRefundTerms, 'trigger' | 'clawback'>>(
  terms: T
) => ({
  ...terms,
  trigger: 'reject' as const,
  clawback: true as const,
});

export type TopUpLeg = {
  /** External id this leg is filed under; seeing it on the ledger means it was paid. */
  id: string;
  kind: 'refund' | 'clawback';
  /** The buyer for a refund, the payout's recipient for a clawback. */
  accountId: number;
  colour: BuzzSpendType;
  amount: number;
};

export type TopUpPlan = { uses: number; refund: number; legs: TopUpLeg[] };

type TopUpStamp = TopUpRefundTerms & {
  shopItemId: number;
  unspent: number;
  plan?: TopUpPlan;
};

type LedgerRow = {
  transactionId: string;
  externalTransactionId?: string | null;
  accountId: number;
  accountType?: string;
  amount: number;
};

type Debit = { transactionId: string; externalId: string; colour: BuzzSpendType; amount: number };
type Payout = { externalId: string; recipientId: number; colour: BuzzSpendType; amount: number };

export type TopUpCharge = {
  prefix: string;
  /** When it was bought; the newest charges are the ones refunded first. */
  date: Date;
  quantity: number;
  debits: Debit[];
  payouts: Payout[];
};

export const topUpLedgerPrefix = (buyerId: number, cosmeticId: number) =>
  `sticker-topup-${buyerId}-${cosmeticId}-`;

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/**
 * Groups a buyer's top-up ledger rows by charge: the buyer's debit per colour (`<P>-<accountType>`) and
 * the creator payouts (`<P>:sell:<creator>:<colour>`). Any other row stops the holding: only these
 * shapes are reversed.
 */
export function groupTopUpLedger(buyerId: number, cosmeticId: number, rows: LedgerRow[]) {
  const shape = new RegExp(
    `^(${topUpLedgerPrefix(buyerId, cosmeticId)}${UUID})(?:-([a-z]+)|:sell:(\\d+):([a-z]+))$`,
    'i'
  );
  const charges = new Map<string, { debits: Debit[]; payouts: Payout[] }>();
  const other: LedgerRow[] = [];
  for (const row of rows) {
    const match = (row.externalTransactionId ?? '').match(shape);
    if (!match || (match[2] && (row.accountId !== buyerId || !row.accountType))) {
      other.push(row);
      continue;
    }
    const [, prefix, debitColour, recipient, payoutColour] = match;
    const charge = charges.get(prefix) ?? { debits: [], payouts: [] };
    charges.set(prefix, charge);
    if (debitColour)
      charge.debits.push({
        transactionId: row.transactionId,
        externalId: row.externalTransactionId!,
        // The leg's own account type, not the id's suffix: the ledger names the suffix.
        colour: row.accountType as BuzzSpendType,
        amount: row.amount,
      });
    else
      charge.payouts.push({
        externalId: row.externalTransactionId!,
        recipientId: Number(recipient),
        colour: payoutColour as BuzzSpendType,
        amount: row.amount,
      });
  }
  return { charges, other };
}

/**
 * Splits `total` across `parts` in proportion to each part's amount, as whole Buzz summing to exactly
 * `total`: each part takes the floor of its share and the remainder goes to the largest fractions.
 */
export function splitExactly(parts: number[], total: number) {
  const sum = parts.reduce((a, b) => a + b, 0);
  if (!sum) return parts.map(() => 0);
  const exact = parts.map((p) => (p * total) / sum);
  const shares = exact.map(Math.floor);
  let left = total - shares.reduce((a, b) => a + b, 0);
  const byFraction = exact
    .map((e, i) => ({ i, f: e - Math.floor(e) }))
    .sort((a, b) => b.f - a.f || a.i - b.i);
  for (const { i } of byFraction) {
    if (left <= 0) break;
    shares[i] += 1;
    left -= 1;
  }
  return shares;
}

/**
 * The legs that refund `unspent` uses across a buyer's charges, newest charge first. Per charge the
 * buyer gets back exactly `uses * price` in the colours they paid, and with `clawback` each payout
 * gives back its share on those uses, rounded down in total. Returns an error when the uses cannot
 * be priced; nothing is guessed.
 */
export function planTopUpRefund({
  buyerId,
  unspent,
  charges,
  clawback,
}: {
  buyerId: number;
  unspent: number;
  charges: TopUpCharge[];
  clawback: boolean;
}): { plan: TopUpPlan } | { error: string } {
  const legs: TopUpLeg[] = [];
  let left = unspent;
  let refund = 0;
  for (const charge of [...charges].sort((a, b) => b.date.getTime() - a.date.getTime())) {
    if (left <= 0) break;
    const paid = charge.debits.reduce((sum, d) => sum + d.amount, 0);
    if (!Number.isInteger(charge.quantity) || charge.quantity < 1 || paid % charge.quantity !== 0)
      return {
        error: `charge ${charge.prefix}: ${paid} Buzz does not price ${charge.quantity} uses`,
      };
    const uses = Math.min(charge.quantity, left);
    left -= uses;
    const buyerTotal = (paid / charge.quantity) * uses;
    refund += buyerTotal;
    splitExactly(
      charge.debits.map((d) => d.amount),
      buyerTotal
    ).forEach((amount, i) => {
      const debit = charge.debits[i];
      legs.push({
        id: `${REFUND_ID_PREFIX}${debit.externalId}`,
        kind: 'refund',
        accountId: buyerId,
        colour: debit.colour,
        amount,
      });
    });
    if (!clawback) continue;
    const pool = charge.payouts.reduce((sum, p) => sum + p.amount, 0);
    splitExactly(
      charge.payouts.map((p) => p.amount),
      Math.floor((pool * uses) / charge.quantity)
    ).forEach((amount, i) => {
      const payout = charge.payouts[i];
      legs.push({
        id: `${REFUND_ID_PREFIX}${payout.externalId}`,
        kind: 'clawback',
        accountId: payout.recipientId,
        colour: payout.colour,
        amount,
      });
    });
  }
  if (left > 0) return { error: `${left} unspent uses exceed the top-ups on the ledger` };
  return { plan: { uses: unspent, refund, legs: legs.filter((l) => l.amount > 0) } };
}

const quantityOf = (details: unknown) => {
  const quantity = (details as { quantity?: unknown } | null | undefined)?.quantity;
  return typeof quantity === 'number' ? quantity : undefined;
};

/**
 * The buyer's top-up charges that `unspent` uses come from, newest first, from the ledger. A charge
 * refunded whole because its grant failed is skipped. Quantities are looked up only for the charges
 * the uses reach, so an older charge that predates recording its quantity does not stop the refund.
 */
export async function readTopUpCharges(
  buyerId: number,
  cosmeticId: number,
  unspent: number
): Promise<{ charges: TopUpCharge[] } | { error: string }> {
  const rows = await getMultiAccountTransactionsByPrefix(topUpLedgerPrefix(buyerId, cosmeticId));
  const { charges: grouped, other } = groupTopUpLedger(buyerId, cosmeticId, rows);
  if (other.length) return { error: `unexpected transactions under the top-ups: ${other.length}` };

  const dated: (Omit<TopUpCharge, 'quantity'> & { details: unknown })[] = [];
  for (const [prefix, { debits, payouts }] of grouped) {
    if (!debits.length) return { error: `charge ${prefix}: payouts without a debit` };
    const refunded = await Promise.all(
      debits.map((d) => getTransactionByExternalId(refundExternalTransactionId(d.transactionId)))
    );
    // A grant that failed refunds the whole charge, and no uses came of it.
    if (refunded.every(Boolean)) continue;
    if (refunded.some(Boolean)) return { error: `charge ${prefix}: partly refunded already` };

    const debit = await getTransactionByExternalId(debits[0].externalId);
    if (!debit?.date) return { error: `charge ${prefix}: not found on the ledger` };
    dated.push({ prefix, date: new Date(debit.date), details: debit.details, debits, payouts });
  }

  if (dated.some((charge) => Date.now() - charge.date.getTime() < TOPUP_SETTLE_MS))
    return { error: 'a top-up bought moments ago is still settling' };

  const charges: TopUpCharge[] = [];
  let left = unspent;
  for (const { details, ...charge } of dated.sort((a, b) => b.date.getTime() - a.date.getTime())) {
    if (left <= 0) break;
    // Charges before quantities were recorded have it only on the creator's payout.
    let quantity = quantityOf(details);
    for (const payout of charge.payouts) {
      if (quantity !== undefined) break;
      quantity = quantityOf((await getTransactionByExternalId(payout.externalId))?.details);
    }
    if (quantity === undefined) return { error: `charge ${charge.prefix}: quantity not recorded` };
    charges.push({ ...charge, quantity });
    left -= quantity;
  }
  return { charges };
}

/** Sends one leg unless its id is already on the ledger; a 409 is success only if the id is there. */
async function sendLegOnce(leg: TopUpLeg, description: string) {
  if (await getTransactionByExternalId(leg.id)) return;
  const toBuyer = leg.kind === 'refund';
  try {
    await withRetries(
      () =>
        createBuzzTransaction({
          fromAccountId: toBuyer ? 0 : leg.accountId,
          ...(toBuyer ? {} : { fromAccountType: leg.colour }),
          toAccountId: toBuyer ? leg.accountId : 0,
          ...(toBuyer ? { toAccountType: leg.colour } : {}),
          amount: leg.amount,
          type: TransactionType.Refund,
          description,
          externalTransactionId: leg.id,
        }),
      MONEY_RETRIES,
      MONEY_RETRY_DELAY_MS
    );
  } catch (error) {
    if (getBuzzApiStatus(error) === 409 && (await getTransactionByExternalId(leg.id))) return;
    throw error;
  }
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export type TopUpOutcome = {
  userId: number;
  /** Who started the refund this holding was frozen under. */
  startedBy: number;
  /** Uses refunded; 0 when the holding had none left and was only taken back. */
  uses: number;
  refunded: number;
  clawedBack: number;
  revoked: number;
  payoutFailures: { id: string; recipientId: number; amount: number; error: string }[];
};
export type TopUpFailure = { userId: number; error: string; refunded?: number };

export async function topUpsStillSold(cosmeticId: number) {
  // primary: decides the freeze scope (orphans only while still sold); a listing restored inside the
  // replica lag must count.
  const listing = await dbWrite.cosmeticShopItem.findFirst({
    where: stickerListingWhere(cosmeticId),
    select: { id: true },
  });
  return !!listing;
}

/** Who a freeze reaches; absent, every buyer's top-up holding of the sticker. */
export type TopUpFreezeScope = {
  userIds?: number[];
  /** Only holdings whose owner holds the sticker by no other route: a top-up with nothing to top up. */
  orphansOnly?: boolean;
  /** With `orphansOnly`: claim keys about to be revoked, which do not count as another route. */
  revoking?: string[];
};

/**
 * Stamps top-up holdings with `terms` and takes their uses away, before any money moves. The
 * creator's own holding is never a sale. A holding already stamped keeps the terms it has.
 */
export async function freezeStickerTopUps({
  shopItemId,
  cosmeticId,
  creatorId,
  terms,
  scope,
}: {
  shopItemId: number;
  cosmeticId: number;
  creatorId: number | null;
  terms: TopUpRefundTerms;
  scope?: TopUpFreezeScope;
}) {
  if (scope?.userIds && !scope.userIds.length) return 0;
  const { trigger, clawback, userId, at } = terms;
  const stamp = JSON.stringify({ trigger, clawback, userId, at, shopItemId });
  return dbWrite.$executeRaw`
    UPDATE "UserCosmetic" uc
    SET data = jsonb_set(
          CASE WHEN jsonb_typeof(uc.data) = 'object' THEN uc.data ELSE '{}'::jsonb END,
          '{topUpRefund}',
          ${stamp}::jsonb || jsonb_build_object('unspent', coalesce(uc."remaining", 0))
        ),
        "remaining" = 0
    WHERE uc."cosmeticId" = ${cosmeticId}
      AND uc."claimKey" = ${TOPUP_CLAIM_KEY_SQL}
      AND uc."userId" IS DISTINCT FROM ${creatorId}
      AND NOT coalesce(uc.data ? 'topUpRefund', false)
      ${scope?.userIds ? Prisma.sql`AND uc."userId" = ANY(${scope.userIds})` : Prisma.empty}
      ${scope?.orphansOnly ? Prisma.sql`AND ${orphanTopUpSql(scope.revoking)}` : Prisma.empty}
  `;
}

/** The refund plan for a buyer's unspent uses, from their charges on the ledger. Reads only. */
export async function planHoldingRefund(
  userId: number,
  cosmeticId: number,
  unspent: number,
  clawback: boolean
) {
  const read = await readTopUpCharges(userId, cosmeticId, unspent);
  return 'error' in read
    ? read
    : planTopUpRefund({ buyerId: userId, unspent, charges: read.charges, clawback });
}

/**
 * True for a top-up holding `uc` whose holder has the sticker by no other route (ignoring
 * `revoking`, holdings about to go). The freeze and the withdrawn-refund sweep must agree on it.
 */
export const orphanTopUpSql = (revoking?: string[]) => Prisma.sql`NOT EXISTS (
  SELECT 1 FROM "UserCosmetic" o
  WHERE o."userId" = uc."userId"
    AND o."cosmeticId" = uc."cosmeticId"
    AND o."claimKey" <> ${TOPUP_CLAIM_KEY_SQL}
    ${
      revoking?.length
        ? // One array parameter: a pack's purchases can outnumber the bind-parameter limit.
          Prisma.sql`AND o."claimKey" <> ALL(${revoking}::text[])`
        : Prisma.empty
    }
)`;

/**
 * Freezes top-up holdings under `freezeWith` (every buyer's, or `freezeScope`'s), then settles every
 * holding stamped for this item, now or earlier (with `takenDown`, every stamped holding of the
 * sticker). Callers normally hold the item's refund lock; a takedown that could not get it runs
 * without. Whether the sticker is still sold is the caller's call.
 */
export async function settleStickerTopUps({
  shopItemId,
  cosmeticId,
  creatorId,
  freezeWith,
  freezeScope,
  settleUserIds,
  takenDown = false,
  description,
}: {
  shopItemId: number;
  cosmeticId: number;
  creatorId: number | null;
  /** The terms new holdings are frozen on; absent when the item owes no new refunds. */
  freezeWith?: TopUpRefundTerms;
  freezeScope?: TopUpFreezeScope;
  /** Settles only these buyers' holdings. */
  settleUserIds?: number[];
  /**
   * The sticker is taken down: every stamped holding of it is settled, whichever item stamped it,
   * and one not yet planned is planned as a takedown refunds a purchase, buyer first and payouts
   * reversed. A plan already stamped stands.
   */
  takenDown?: boolean;
  description: string;
}) {
  if (freezeWith)
    await freezeStickerTopUps({
      shopItemId,
      cosmeticId,
      creatorId,
      terms: freezeWith,
      scope: freezeScope,
    });
  if (settleUserIds && !settleUserIds.length) return { settled: [], failures: [] };

  // primary: a holding frozen a moment ago must be visible.
  const owed = await dbWrite.$queryRaw<{ userId: number; stamp: TopUpStamp }[]>`
    SELECT "userId", data->'topUpRefund' AS stamp
    FROM "UserCosmetic"
    WHERE "cosmeticId" = ${cosmeticId}
      AND "claimKey" = ${TOPUP_CLAIM_KEY_SQL}
      AND ${
        takenDown
          ? Prisma.sql`coalesce(data ? 'topUpRefund', false)`
          : Prisma.sql`data->'topUpRefund'->>'shopItemId' = ${String(shopItemId)}`
      }
      ${settleUserIds ? Prisma.sql`AND "userId" = ANY(${settleUserIds})` : Prisma.empty}
    ORDER BY "userId"
  `;

  const settled: TopUpOutcome[] = [];
  const failures: TopUpFailure[] = [];
  for (const { userId, stamp: stamped } of owed) {
    // A plan's legs are fixed when stamped; a takedown still settles it buyer first.
    const stamp: TopUpStamp = !takenDown
      ? stamped
      : stamped.plan
      ? { ...stamped, trigger: 'reject' }
      : asTakedownTerms(stamped);
    try {
      // Stored, so a later settle by the stamping listing (not itself taken down) also runs buyer
      // first and never gives uses back after a refund leg has landed.
      if (stamp.trigger !== stamped.trigger || stamp.clawback !== stamped.clawback)
        await dbWrite.$executeRaw`
          UPDATE "UserCosmetic"
          SET data = jsonb_set(
                data,
                '{topUpRefund}',
                data->'topUpRefund' || jsonb_build_object('trigger', ${stamp.trigger}::text, 'clawback', ${stamp.clawback}::boolean)
              )
          WHERE "userId" = ${userId}
            AND "cosmeticId" = ${cosmeticId}
            AND "claimKey" = ${TOPUP_CLAIM_KEY_SQL}
            AND coalesce(data ? 'topUpRefund', false)
        `;
      const outcome = await settleHolding({ userId, cosmeticId, stamp, description });
      if ('error' in outcome) failures.push({ userId, ...outcome });
      else settled.push(outcome);
    } catch (error) {
      failures.push({ userId, error: messageOf(error) });
    }
  }
  return { settled, failures };
}

/**
 * Gives back the uses of a holding frozen with no plan stamped yet. No leg is sent before its plan is
 * stored, so such a holding has moved no money.
 */
export async function restoreUnplannedTopUp(userId: number, cosmeticId: number) {
  await dbWrite.$executeRaw`
    UPDATE "UserCosmetic"
    SET "remaining" = coalesce("remaining", 0)
          + coalesce((data->'topUpRefund'->>'unspent')::int, 0),
        data = data - 'topUpRefund'
    WHERE "userId" = ${userId}
      AND "cosmeticId" = ${cosmeticId}
      AND "claimKey" = ${TOPUP_CLAIM_KEY_SQL}
      AND coalesce(data ? 'topUpRefund', false)
      AND NOT coalesce(data->'topUpRefund' ? 'plan', false)
  `;
}

async function unfreeze(userId: number, cosmeticId: number, unspent: number) {
  await dbWrite.$executeRaw`
    UPDATE "UserCosmetic"
    SET "remaining" = coalesce("remaining", 0) + ${unspent}, data = data - 'topUpRefund'
    WHERE "userId" = ${userId}
      AND "cosmeticId" = ${cosmeticId}
      AND "claimKey" = ${TOPUP_CLAIM_KEY_SQL}
      AND coalesce(data ? 'topUpRefund', false)
  `;
}

async function settleHolding({
  userId,
  cosmeticId,
  stamp,
  description,
}: {
  userId: number;
  cosmeticId: number;
  stamp: TopUpStamp;
  description: string;
}): Promise<TopUpOutcome | { error: string; refunded?: number }> {
  let plan = stamp.plan;
  if (!plan) {
    let planned: { plan: TopUpPlan } | { error: string } = {
      plan: { uses: 0, refund: 0, legs: [] },
    };
    if (stamp.unspent > 0) {
      planned = await planHoldingRefund(userId, cosmeticId, stamp.unspent, stamp.clawback);
    }
    // Still frozen and unpaid: the caller reports it as a failed refund, every run, until a person
    // settles it.
    if ('error' in planned) return { error: `top-up refund cannot be planned: ${planned.error}` };
    await dbWrite.$executeRaw`
      UPDATE "UserCosmetic"
      SET data = jsonb_set(data, '{topUpRefund,plan}', ${JSON.stringify(planned.plan)}::jsonb)
      WHERE "userId" = ${userId}
        AND "cosmeticId" = ${cosmeticId}
        AND "claimKey" = ${TOPUP_CLAIM_KEY_SQL}
        AND NOT coalesce(data->'topUpRefund' ? 'plan', false)
    `;
    // Another run may have planned it first; that plan is the one paid.
    const [row] = await dbWrite.$queryRaw<{ plan: TopUpPlan | null }[]>`
      SELECT data->'topUpRefund'->'plan' AS plan
      FROM "UserCosmetic"
      WHERE "userId" = ${userId}
        AND "cosmeticId" = ${cosmeticId}
        AND "claimKey" = ${TOPUP_CLAIM_KEY_SQL}
    `;
    if (!row?.plan) return { error: 'top-up holding changed while it was being planned' };
    plan = row.plan;
  }

  const refunds = plan.legs.filter((l) => l.kind === 'refund');
  const clawbacks = plan.legs.filter((l) => l.kind === 'clawback');
  const payoutFailures: TopUpOutcome['payoutFailures'] = [];
  let clawedBack = 0;

  // As with a purchase: on archive the creator pays first and nothing is refunded until they have.
  const creatorFirst = stamp.trigger === 'archive' && clawbacks.length > 0;
  if (creatorFirst)
    for (const leg of clawbacks) {
      try {
        await sendLegOnce(leg, description);
        clawedBack += leg.amount;
      } catch (error) {
        // A purchase keeps its cosmetic until the creator pays; so does a top-up holding. While
        // nothing of the creator's has come back, the uses are given back and the holding is frozen
        // again on the next run. Once a leg has landed, the plan that sized it must stand.
        if (clawedBack === 0) await unfreeze(userId, cosmeticId, stamp.unspent);
        return { error: messageOf(error) };
      }
    }

  let refunded = 0;
  for (const leg of refunds) {
    try {
      await sendLegOnce(leg, description);
      refunded += leg.amount;
    } catch (error) {
      return { error: messageOf(error), refunded };
    }
  }

  // A payout that won't come back does not hold the buyer's refund; it is reported for a person.
  if (!creatorFirst)
    for (const leg of clawbacks) {
      try {
        await sendLegOnce(leg, description);
        clawedBack += leg.amount;
      } catch (error) {
        payoutFailures.push({
          id: leg.id,
          recipientId: leg.accountId,
          amount: leg.amount,
          error: messageOf(error),
        });
      }
    }

  const { revoked } = await revokeCosmeticsFromUsers({
    userIds: [userId],
    cosmeticIds: [cosmeticId],
    claimKeys: [STICKER_TOPUP_CLAIM_KEY],
  });
  return {
    userId,
    startedBy: stamp.userId,
    uses: plan.uses,
    refunded,
    clawedBack,
    revoked,
    payoutFailures,
  };
}
