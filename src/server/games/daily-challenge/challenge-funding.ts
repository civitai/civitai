/**
 * Funding for user-created (entry-fee) challenges.
 *
 * Money is held in the platform account (id 0): the creator's optional initial prize and
 * every participant's entry fee are transferred INTO account 0, and winner payouts at
 * completion come back OUT of account 0. Because the pool only grows by what was actually
 * collected (net of the house cut), payouts are covered by collections — nothing is minted
 * net. Account 0 has NO balance floor, so a refund must reverse a REAL prior charge — never
 * issue a fresh credit, or that credit is minted Buzz.
 *
 * Each entry fee is charged as TWO transactions per (challenge, image):
 *   - house cut:  `challenge-entry-house-${challengeId}-${imageId}` — NEVER refunded
 *   - pool part:  `challenge-entry-fee-${challengeId}-${imageId}`  — refunded only on void
 * so voiding a challenge returns participants' pool contributions while the house keeps its
 * cut, without any amount math at refund time (the prefix refund can only see pool charges).
 *
 * Charges use deterministic externalTransactionId values so re-charge attempts are idempotent.
 * CRITICAL INVARIANT: an entry-fee charge is NEVER refunded outside of challenge cancellation.
 * The buzz ledger keeps a refunded transaction's externalTransactionId occupied (a retry is
 * answered as a duplicate of it), so any refunded leg would look "already paid" to a later
 * retry and the entry would commit for free. Instead of refunding on partial failure, we report
 * exactly which images are fully paid and the caller commits only those; a half-paid image
 * self-heals on retry (the paid leg is found on the ledger, the missing leg is charged).
 *
 * Cancellation reverses the actual charges (never mints a fresh credit): pool parts via a
 * prefix refund over `challenge-entry-fee-${challengeId}-`, the initial prize via a prefix
 * refund over `challenge-initial-prize-${challengeId}-creator`. Both prefixes end in a
 * non-numeric token so one challenge's refund can't collide with another's (5 vs 50, 51, ...).
 */
import { TRPCError } from '@trpc/server';
import { recordPaidChallengeEntries } from '@civitai/db-queries/challenge-entry-fee';
import { dbRead } from '~/server/db/client';
import { kyselyWrite } from '~/server/db/kyselyDb';
import type { ChallengeBuzzType } from '~/server/games/daily-challenge/challenge-currency';
import { dedupeWinnersForPayout } from '~/server/games/daily-challenge/challenge-winner-reconcile';
import { logToAxiom } from '~/server/logging/client';
import {
  createBuzzTransaction,
  createBuzzTransactionMany,
  getTransactionByExternalId,
} from '~/server/services/buzz.service';
import { refundAllLegsByPrefix } from '~/server/services/buzz-prefix-refund';
import type { PrizeInput } from '~/server/services/prize.service';
import { TransactionType } from '~/shared/constants/buzz.constants';
import {
  CHALLENGE_ENTRY_HOUSE_CUT,
  getEntryPoolContribution,
} from '~/shared/constants/challenge.constants';
import {
  ChallengeSource,
  CollectionItemStatus,
  PrizeSourceType,
} from '~/shared/utils/prisma/enums';
import { createLogger } from '~/utils/logging';
import {
  recordChallengeEntryFeesBuzz,
  recordChallengeRefundBuzz,
  recordChallengeRefundFailure,
  recordChallengeWinnerDuplicatePick,
} from '~/server/prom/challenge.metrics';

const log = createLogger('challenge-funding', 'yellow');

const houseFeeExternalId = (challengeId: number, imageId: number) =>
  `challenge-entry-house-${challengeId}-${imageId}`;
const poolFeeExternalId = (challengeId: number, imageId: number) =>
  `challenge-entry-fee-${challengeId}-${imageId}`;

/** Escrow the creator's optional initial prize when a user challenge is created. Idempotent. */
export async function chargeInitialPrize({
  challengeId,
  userId,
  amount,
  fromAccountType,
}: {
  challengeId: number;
  userId: number;
  amount: number;
  fromAccountType: ChallengeBuzzType;
}) {
  if (amount <= 0) return;
  await createBuzzTransaction({
    fromAccountId: userId,
    toAccountId: 0,
    fromAccountType,
    type: TransactionType.Purchase,
    amount,
    description: 'Challenge initial prize pool',
    // Trailing `-creator` keeps prefix matches unambiguous vs other challenge ids (challenge 5 would
    // otherwise prefix-match 50, 51, ...). The currency suffix scopes the id per wallet: a refunded
    // green charge leaves its id occupied in the ledger, and `POST /transaction` answers a duplicate
    // id with 200 and the existing transaction id, moving nothing. A later yellow re-charge on a
    // shared id would therefore look escrowed while the pool stayed unfunded, with no error.
    // `-creator` prefix matchers still match both `-creator-green` and `-creator-yellow`.
    externalTransactionId: `challenge-initial-prize-${challengeId}-creator-${fromAccountType}`,
    details: { challengeId },
  });
  log(`Escrowed ${amount} buzz initial prize for challenge ${challengeId}`);
}

export type ChargeEntryFeesResult = {
  /** Images whose house AND pool legs are both settled — safe to commit as entries. */
  paidImageIds: number[];
  /** Images with at least one leg missing — must NOT be committed. Retry self-heals. */
  unpaidImageIds: number[];
};

/**
 * Charge a participant the entry fee for each accepted entry and grow the prize pool by the
 * net (fee minus house cut). Each leg is idempotent per (challenge, image) via its
 * deterministic externalTransactionId.
 *
 * On a shortfall (insufficient funds mid-batch) nothing is refunded — see the header
 * invariant. Instead the per-image ledger state is verified and the result partitions the
 * images into fully-paid (commit them) and unpaid (reject them). A house-leg-only image is
 * reported unpaid; its house charge stays in account 0 (logged below) and completes into a
 * full payment if the user retries.
 *
 * Intended to run inside the entry-submission flow; callers commit ONLY `paidImageIds`.
 */
export async function chargeEntryFees({
  challengeId,
  collectionId,
  userId,
  imageIds,
  entryFee,
  fromAccountType,
}: {
  challengeId: number;
  collectionId: number;
  userId: number;
  imageIds: number[];
  entryFee: number;
  fromAccountType: ChallengeBuzzType;
}): Promise<ChargeEntryFeesResult> {
  if (entryFee <= 0 || imageIds.length === 0) return { paidImageIds: imageIds, unpaidImageIds: [] };

  const houseAmount = Math.min(entryFee, CHALLENGE_ENTRY_HOUSE_CUT);
  const poolAmount = entryFee - houseAmount;

  // House legs first: if the payer runs dry mid-submission the orphaned leg is the (small,
  // non-refundable anyway) house cut rather than the pool contribution.
  //
  // Only legs missing from the ledger are sent. Buzz reports a replayed leg in `transactions`
  // (with the existing id) today and in `conflicts` once it stops pre-checking duplicates, so a
  // batch count alone cannot tell a first charge from a re-validation of the same image.
  const houseCharged = await filterChargedImageIds(imageIds, (imageId) =>
    houseFeeExternalId(challengeId, imageId)
  );
  const houseResult = await chargeMissingLegs(
    imageIds.filter((imageId) => !houseCharged.includes(imageId)),
    (imageId) => ({
      fromAccountId: userId,
      toAccountId: 0,
      fromAccountType,
      type: TransactionType.Purchase,
      amount: houseAmount,
      description: 'Challenge entry fee (house)',
      externalTransactionId: houseFeeExternalId(challengeId, imageId),
      details: { challengeId, imageId },
    })
  );
  const houseSettled =
    houseCharged.length + houseResult.transactions.length + houseResult.conflicts.length;

  // createBuzzTransactionMany SILENTLY DROPS insufficient-funds results (it does not throw)
  // and successes come back as opaque ids, so when the counts don't reconcile the only
  // reliable per-image source of truth is the ledger itself.
  const housePaidIds =
    houseSettled >= imageIds.length
      ? imageIds
      : await filterChargedImageIds(imageIds, (imageId) =>
          houseFeeExternalId(challengeId, imageId)
        );

  // Pool legs only for images whose house leg is settled, so a fully-dropped image never
  // ends up pool-only. entryFee <= house cut ⇒ no pool leg at all (fee is all house).
  let poolPaidIds = housePaidIds;
  let newPoolCharges = 0;
  let poolCreditIds: number[] = [];
  if (poolAmount > 0 && housePaidIds.length > 0) {
    const poolLegs = await readLegs(housePaidIds, (imageId) =>
      poolFeeExternalId(challengeId, imageId)
    );
    const poolCharged = housePaidIds.filter((imageId) => poolLegs.get(imageId) != null);
    const poolToCharge = housePaidIds.filter((imageId) => poolLegs.get(imageId) == null);
    const poolResult = await chargeMissingLegs(poolToCharge, (imageId) => ({
      fromAccountId: userId,
      toAccountId: 0,
      fromAccountType,
      type: TransactionType.Purchase,
      amount: poolAmount,
      description: 'Challenge entry fee (prize pool)',
      externalTransactionId: poolFeeExternalId(challengeId, imageId),
      details: { challengeId, imageId, [POOL_CREDIT_MARKER]: true },
    }));
    newPoolCharges = poolResult.transactions.length;
    const poolSettled = poolCharged.length + newPoolCharges + poolResult.conflicts.length;
    poolPaidIds =
      poolSettled >= housePaidIds.length
        ? housePaidIds
        : await filterChargedImageIds(housePaidIds, (imageId) =>
            poolFeeExternalId(challengeId, imageId)
          );

    // A pool leg funds the pool only when this code charged it: a pod running the code from
    // before ChallengeEntryFee credited its own legs, so crediting one again on its first record
    // would double the pool. A leg found on the ledger, or sent in a batch that reported a
    // conflict, credits only with the marker; a missing marker records it uncredited.
    const noConflicts = poolResult.conflicts.length === 0;
    const recheck = noConflicts
      ? new Map<number, LedgerLeg>()
      : await readLegs(poolToCharge, (imageId) => poolFeeExternalId(challengeId, imageId));
    const paidPool = new Set(poolPaidIds);
    poolCreditIds = housePaidIds.filter((imageId) => {
      if (!paidPool.has(imageId)) return false;
      if (poolLegs.get(imageId) != null) return hasPoolCreditMarker(poolLegs.get(imageId));
      return noConflicts || hasPoolCreditMarker(recheck.get(imageId));
    });
  }

  const paidImageIds = poolPaidIds;
  const paidSet = new Set(paidImageIds);
  const unpaidImageIds = imageIds.filter((id) => !paidSet.has(id));

  // The pool grows once per credited image, when it is first recorded, so neither re-validation
  // nor a retry after a pool leg committed and the call threw can miss or double the credit. A
  // paid image the caller ends up not committing still backs the pool with real Buzz (never
  // minted), and the void refund returns it.
  await recordPaidChallengeEntries(kyselyWrite, {
    challengeId,
    collectionId,
    userId,
    imageIds: paidImageIds,
    creditImageIds: poolCreditIds,
    poolContribution: poolAmount > 0 ? getEntryPoolContribution(entryFee) : 0,
  });

  if (unpaidImageIds.length > 0) {
    const houseOrphans =
      paidSet.size < housePaidIds.length ? housePaidIds.filter((id) => !paidSet.has(id)) : [];
    logToAxiom({
      type: 'warning',
      name: 'challenge-entry-fee-partial-charge',
      message: 'Entry fee batch settled partially; unpaid images will not be committed',
      challengeId,
      userId,
      paidImageIds,
      unpaidImageIds,
      // House leg charged but pool leg dropped: 25 buzz sits in account 0 until the user
      // retries (completing the payment) or forever if they never do. Never refunded — see
      // the header invariant for why a refund here would enable free entries.
      houseOnlyImageIds: houseOrphans,
    });
  }

  // Economy telemetry: Buzz newly charged this call (house + pool legs charged for the FIRST time —
  // conflicts/retries already counted on the original charge, so this can't double-count). Entry
  // fees only exist on source=User challenges.
  recordChallengeEntryFeesBuzz({
    source: ChallengeSource.User,
    buzzType: fromAccountType,
    amount: houseResult.transactions.length * houseAmount + newPoolCharges * poolAmount,
  });

  return { paidImageIds, unpaidImageIds };
}

type LedgerLeg = Awaited<ReturnType<typeof getTransactionByExternalId>> | undefined;

/** Ledger truth per image for one leg kind — survives crashes and unknown batch results. */
async function readLegs(imageIds: number[], toExternalId: (imageId: number) => string) {
  const legs = await Promise.all(
    imageIds.map((imageId) => getTransactionByExternalId(toExternalId(imageId)))
  );
  return new Map<number, LedgerLeg>(imageIds.map((imageId, i) => [imageId, legs[i]]));
}

async function filterChargedImageIds(
  imageIds: number[],
  toExternalId: (imageId: number) => string
) {
  const legs = await readLegs(imageIds, toExternalId);
  return imageIds.filter((imageId) => legs.get(imageId) != null);
}

/** Set in the details of every pool leg charged by code that records the leg in ChallengeEntryFee. */
const POOL_CREDIT_MARKER = 'recordsPaid';
const hasPoolCreditMarker = (leg: LedgerLeg) =>
  (leg?.details as Record<string, unknown> | null | undefined)?.[POOL_CREDIT_MARKER] === true;

/** One batch for the legs not yet on the ledger; no call when there are none. */
async function chargeMissingLegs(
  imageIds: number[],
  toTransaction: (imageId: number) => Parameters<typeof createBuzzTransactionMany>[0][number]
) {
  if (imageIds.length === 0) return { transactions: [], conflicts: [] };
  return createBuzzTransactionMany(imageIds.map(toTransaction));
}

/**
 * Reverse the funds collected for a user-created challenge when it is cancelled/voided: the
 * POOL portion of every entry fee that was actually charged, plus the creator's initial prize
 * if one was charged. House-cut legs (`challenge-entry-house-...`) are deliberately outside
 * the refunded prefix — the house cut is non-refundable. Nothing is minted — each refund
 * reverses a real prior charge, not a fresh credit.
 *
 * Re-runnable: pool legs are reversed by a single prefix refund over the actual
 * `challenge-entry-fee-${challengeId}-` charges, and the initial prize by a prefix refund over the
 * actual `challenge-initial-prize-${challengeId}-creator` charge; the buzz refund endpoints do not
 * re-reverse an already-refunded transaction. No-op for non-User challenges, entryFee <= 0, and
 * challenges with no initial prize.
 */
/**
 * Reverse one challenge-fund prefix and return the transactions and Buzz this call reversed. A
 * prefix matching nothing (a challenge that never took a paid entry, a prize never charged) and
 * legs an earlier void already reversed both count as zero, so neither aborts the surrounding
 * void/delete.
 */
async function refundChallengeFundsByPrefix(input: {
  externalTransactionIdPrefix: string;
  description: string;
  details: { challengeId: number };
}): Promise<{ count: number; amount: number }> {
  try {
    const { refundedLegs, refundedAmount } = await refundAllLegsByPrefix(input);
    return { count: refundedLegs, amount: refundedAmount };
  } catch (e) {
    // Kept for a NOT_FOUND raised without a buzz cause — the tolerance predates mapError
    // carrying one, and callers below rely on it.
    if (e instanceof TRPCError && e.code === 'NOT_FOUND') return { count: 0, amount: 0 };
    throw e;
  }
}

export async function refundUserChallengeFunds(
  challengeId: number,
  // Telemetry-only: what triggered the refund. Normalized to void|delete|other in the metric
  // helper; does not affect refund behavior.
  reason: 'void' | 'delete' | 'completion' | 'other' = 'other'
) {
  const challenge = await dbRead.challenge.findUnique({
    where: { id: challengeId },
    select: {
      source: true,
      basePrizePool: true,
      createdById: true,
      entryFee: true,
      buzzType: true,
    },
  });
  if (!challenge || challenge.source !== ChallengeSource.User) return { refundedEntries: 0 };

  let refundedEntries = 0;
  try {
    let refundedAmount = 0;
    if (challenge.entryFee > 0) {
      // The trailing `-` keeps this prefix from matching another challenge's fees (e.g. challenge 5's
      // `challenge-entry-fee-5-` never matches challenge 50's `challenge-entry-fee-50-...`).
      const res = await refundChallengeFundsByPrefix({
        externalTransactionIdPrefix: `challenge-entry-fee-${challengeId}-`,
        description: 'Challenge cancelled — entry fee refund',
        details: { challengeId },
      });
      refundedEntries = res.count;
      refundedAmount += res.amount;
    }

    if (challenge.basePrizePool > 0 && challenge.createdById != null) {
      // Reverse the actual escrow charge by its collision-safe prefix (mint-safe) — the `-creator`
      // token makes this prefix unambiguous vs other challenge ids (5 vs 50, 51, ...).
      const res = await refundChallengeFundsByPrefix({
        externalTransactionIdPrefix: `challenge-initial-prize-${challengeId}-creator`,
        description: 'Challenge cancelled — initial prize refund',
        details: { challengeId },
      });
      refundedAmount += res.amount;
    }

    recordChallengeRefundBuzz({
      source: challenge.source,
      buzzType: challenge.buzzType,
      reason,
      amount: refundedAmount,
    });
  } catch (e) {
    // A real refund failure (NOT_FOUND is already swallowed as a no-op inside the prefix helper);
    // count it, then rethrow so the caller's void/delete recovery path is unchanged.
    recordChallengeRefundFailure({ source: challenge.source, reason });
    throw e;
  }

  log(
    `Refunded ${refundedEntries} entry-fee pool contributions + initial prize for cancelled challenge ${challengeId}`
  );
  return { refundedEntries };
}

/**
 * Alert when a completing user challenge holds less Buzz than its accepted entries imply. An
 * entry that reached the collection without a paid pool leg still competes for the prizes, so
 * the shortfall silently shrinks every winner's payout (challenge 413 completed with 2 entries
 * and a pool of 0, paying its winners nothing). Never throws — reporting only.
 */
export async function reportPoolFundingShortfall({
  challengeId,
  collectionId,
}: {
  challengeId: number;
  collectionId: number | null;
}) {
  if (!collectionId) return;

  const challenge = await dbRead.challenge.findUnique({
    where: { id: challengeId },
    select: { source: true, entryFee: true, basePrizePool: true, prizePool: true },
  });
  if (!challenge || challenge.source !== ChallengeSource.User || challenge.entryFee <= 0) return;

  const entryCount = await dbRead.collectionItem.count({
    where: { collectionId, status: CollectionItemStatus.ACCEPTED },
  });
  const expectedPool =
    challenge.basePrizePool + getEntryPoolContribution(challenge.entryFee) * entryCount;
  const shortfall = expectedPool - challenge.prizePool;
  if (shortfall <= 0) return;

  logToAxiom({
    type: 'warning',
    name: 'challenge-pool-funding-shortfall',
    message: 'Challenge completing with a prize pool below what its accepted entries imply',
    challengeId,
    entryCount,
    entryFee: challenge.entryFee,
    prizePool: challenge.prizePool,
    expectedPool,
    shortfall,
  });
}

/**
 * The idempotency key a winner-prize payout is settled under.
 *
 * Module-private on purpose. It has no consumer outside this file, and 15 test suites mock
 * `challenge-funding` with an explicit export list — so an unused export here is a live tripwire:
 * the first file to import it gets `undefined` under those mocks rather than a missing-export error.
 * Tests that assert on payout keys spell the string out literally instead, deliberately, so that a
 * change to the format fails them rather than being mirrored into the expectation.
 */
function winnerPayoutExternalId(challengeId: number, userId: number, position: number) {
  return `challenge-winner-prize-${challengeId}-${userId}-place-${position}`;
}

/**
 * Build the winner prizes for a challenge. Each is plain Buzz: the winner picks the currency when
 * claiming, whatever the pool was funded in.
 *
 * Pure apart from one never-throwing counter increment on the duplicate-drop branch — see below for
 * why a silent drop here would be the worst possible failure.
 */
export function buildWinnerPrizes({
  challengeId,
  title,
  winners,
}: {
  challengeId: number;
  title: string;
  winners: Array<{ userId: number; imageId?: number | null; position: number; prize: number }>;
}): PrizeInput[] {
  // Both callers dedupe before they get here (so they can report the anomaly with the challenge
  // context they hold), which makes this a no-op on every current path. It is applied anyway
  // because this function is the single choke point every winner payout passes through, and a
  // duplicate id inside one batch is handed to an external Buzz service whose within-batch
  // behaviour is not observable from this repo. Guaranteeing the invariant here costs one pass and
  // removes the need to trust that a future caller remembers.
  //
  // If this branch ever fires, a caller reached the money path with duplicates and did NOT report
  // it — the drop is real money not paid, and this counter is the only trace it leaves. It is
  // tagged `origin: 'chokepoint'` rather than being distinguished by an absent `source`: the
  // challenge's source genuinely isn't in scope here, but `normSource` also folds enum drift and a
  // caller's own null source into `unknown`, so `source` alone cannot tell those three apart.
  const { winners: payable, dropped } = dedupeWinnersForPayout(winners);
  if (dropped.length)
    recordChallengeWinnerDuplicatePick({ count: dropped.length, origin: 'chokepoint' });
  return payable.map((entry) => ({
    userId: entry.userId,
    sourceType: PrizeSourceType.Challenge,
    sourceId: challengeId,
    subjectId: entry.imageId ?? null,
    position: entry.position,
    amount: entry.prize,
    title: `Challenge Winner Prize #${entry.position}: ${title}`,
    externalTransactionId: winnerPayoutExternalId(challengeId, entry.userId, entry.position),
  }));
}

/**
 * The stored pool currency for a challenge; falls back to yellow when the row is missing or holds
 * an unexpected value. NOTE: this is not a substitute for the migration — before the `buzzType`
 * column exists, the select itself throws. Apply the ALTER before deploying (see the migration).
 */
export async function getChallengeBuzzType(challengeId: number): Promise<ChallengeBuzzType> {
  const challenge = await dbRead.challenge.findUnique({
    where: { id: challengeId },
    select: { buzzType: true },
  });
  return challenge?.buzzType === 'green' ? 'green' : 'yellow';
}
