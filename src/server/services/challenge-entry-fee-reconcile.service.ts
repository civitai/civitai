import {
  getMultiAccountTransactionsByPrefix,
  getTransactionByExternalId,
} from '~/server/services/buzz.service';
import { getPrefixRefundState } from '~/server/services/buzz-prefix-refund';
import {
  entryFeeLegPrefix,
  hasPoolCreditMarker,
  poolFeeExternalId,
} from '~/server/games/daily-challenge/challenge-entry-fee-ledger';
import { dbRead } from '~/server/db/client';
import { kyselyRead, kyselyWrite } from '~/server/db/kyselyDb';
import { ChallengeSource } from '~/shared/utils/prisma/enums';

// Finds entry fees paid in full (house and pool legs on the ledger, the pool leg not refunded) whose
// entry is not in the challenge's collection, and says what is known about each. Reads only, except
// `backfillChallengeEntryFees` with `write`. Run through scripts/challenge-entry-fee-reconcile.ts.

export type EntryFeeVerdict =
  /**
   * Legs on the ledger, no paid record: the charge committed and the call threw before recording.
   * Legs charged by pre-table code also land here until `backfillChallengeEntryFees` has run.
   */
  | 'charge-threw'
  /** Recorded as paid, never entered, and no removal stamped: the save that charged failed after. */
  | 'paid-never-entered'
  /** The entry existed after it was paid and was later deleted (by its owner, a moderator, or with its image). */
  | 'withdrawn'
  /** Charged before removals were recorded: cannot tell a withdrawal from an entry that never landed. */
  | 'cannot-tell';

export type EntryFeeCandidate = {
  challengeId: number;
  challengeStatus: string;
  collectionId: number;
  imageId: number;
  userId: number | null;
  houseTransactionId: string;
  poolTransactionId: string;
  verdict: EntryFeeVerdict;
  /** Whether a withdrawal is proven ('withdrawn'), ruled out, or unknown. */
  withdrawal: 'proven' | 'ruled-out' | 'unknown';
};

type Leg = { transactionId: string; externalTransactionId: string; accountId: number };
type PaidRow = {
  imageId: number;
  userId: number;
  entryRemovedAt: Date | null;
  backfilled: boolean;
};

const imageIdOf = (leg: Leg, prefix: string) => {
  const rest = leg.externalTransactionId.startsWith(prefix)
    ? leg.externalTransactionId.slice(prefix.length)
    : '';
  return /^\d+$/.test(rest) ? Number(rest) : null;
};

/** Pairs the legs by image and classifies every fully paid image that has no entry. */
export function classifyEntryFees({
  challenge,
  houseLegs,
  poolLegs,
  refundedPoolTransactionIds,
  enteredImageIds,
  paidRows,
}: {
  challenge: { id: number; status: string; collectionId: number };
  houseLegs: Leg[];
  poolLegs: Leg[];
  refundedPoolTransactionIds: Set<string>;
  enteredImageIds: Set<number>;
  paidRows: PaidRow[];
}): EntryFeeCandidate[] {
  const housePrefix = entryFeeLegPrefix('house', challenge.id);
  const poolPrefix = entryFeeLegPrefix('fee', challenge.id);
  const house = new Map(houseLegs.map((leg) => [imageIdOf(leg, housePrefix), leg]));
  const paid = new Map(paidRows.map((row) => [row.imageId, row]));
  const candidates: EntryFeeCandidate[] = [];
  for (const pool of poolLegs) {
    const imageId = imageIdOf(pool, poolPrefix);
    if (imageId == null || refundedPoolTransactionIds.has(pool.transactionId)) continue;
    const houseLeg = house.get(imageId);
    if (!houseLeg || enteredImageIds.has(imageId)) continue;
    const row = paid.get(imageId);
    const verdict: EntryFeeVerdict = !row
      ? 'charge-threw'
      : row.entryRemovedAt
      ? 'withdrawn'
      : row.backfilled
      ? 'cannot-tell'
      : 'paid-never-entered';
    candidates.push({
      challengeId: challenge.id,
      challengeStatus: challenge.status,
      collectionId: challenge.collectionId,
      imageId,
      userId: row?.userId ?? null,
      houseTransactionId: houseLeg.transactionId,
      poolTransactionId: pool.transactionId,
      verdict,
      withdrawal:
        verdict === 'withdrawn' ? 'proven' : verdict === 'cannot-tell' ? 'unknown' : 'ruled-out',
    });
  }
  return candidates;
}

/** Entry-fee challenges in any status, with a collection. */
export function getEntryFeeChallenges() {
  return dbRead.challenge.findMany({
    where: { source: ChallengeSource.User, entryFee: { gt: 0 }, collectionId: { not: null } },
    select: { id: true, status: true, collectionId: true },
    orderBy: { id: 'asc' },
  });
}

async function readChallengeLedger(challengeId: number) {
  const [houseLegs, poolLegs, poolRefunds] = await Promise.all([
    getMultiAccountTransactionsByPrefix(entryFeeLegPrefix('house', challengeId)),
    getMultiAccountTransactionsByPrefix(entryFeeLegPrefix('fee', challengeId)),
    getPrefixRefundState(entryFeeLegPrefix('fee', challengeId)),
  ]);
  return {
    houseLegs,
    poolLegs,
    refundedPoolTransactionIds: new Set(poolRefunds.reversed.map((leg) => leg.transactionId)),
  };
}

export async function scanChallengeEntryFees(challenge: {
  id: number;
  status: string;
  collectionId: number;
}) {
  const ledger = await readChallengeLedger(challenge.id);
  const [entries, paidRows] = await Promise.all([
    kyselyRead
      .selectFrom('CollectionItem')
      .select('imageId')
      .where('collectionId', '=', challenge.collectionId)
      .where('imageId', 'is not', null)
      .execute(),
    kyselyRead
      .selectFrom('ChallengeEntryFee')
      .select(['imageId', 'userId', 'entryRemovedAt', 'backfilled'])
      .where('challengeId', '=', challenge.id)
      .execute(),
  ]);
  const candidates = classifyEntryFees({
    challenge,
    ...ledger,
    enteredImageIds: new Set(entries.map((e) => e.imageId as number)),
    paidRows,
  });
  for (const candidate of candidates) {
    if (candidate.userId != null) continue;
    const pool = await getTransactionByExternalId(
      poolFeeExternalId(challenge.id, candidate.imageId)
    );
    candidate.userId = pool?.fromAccountId ?? null;
  }
  return candidates;
}

/**
 * Records as paid, with `backfilled`, every image of the challenge whose house and pool legs are
 * on the ledger (pool not refunded) and that has no paid record. Never touches prizePool: those
 * legs were credited when they were charged. A marked pool leg is left out: its pool credit is
 * still owed and lands when the charging code records it. Run after the migration and again once no old pods
 * remain. Returns how many it would insert, or inserted with `write`.
 */
export async function backfillChallengeEntryFees(
  challenge: { id: number; collectionId: number },
  { write }: { write: boolean }
) {
  const { houseLegs, poolLegs, refundedPoolTransactionIds } = await readChallengeLedger(
    challenge.id
  );
  const housePrefix = entryFeeLegPrefix('house', challenge.id);
  const poolPrefix = entryFeeLegPrefix('fee', challenge.id);
  const houseImageIds = new Set(houseLegs.map((leg) => imageIdOf(leg, housePrefix)));
  const paidLegs = poolLegs.flatMap((leg) => {
    const imageId = imageIdOf(leg, poolPrefix);
    if (imageId == null || refundedPoolTransactionIds.has(leg.transactionId)) return [];
    return houseImageIds.has(imageId) ? [{ leg, imageId }] : [];
  });
  const rows = [];
  // The payer is the leg's from-account; the prefix listing does not say which side it lists.
  for (const { leg, imageId } of paidLegs) {
    const transaction = await getTransactionByExternalId(leg.externalTransactionId);
    if (!transaction || hasPoolCreditMarker(transaction)) continue;
    rows.push({
      challengeId: challenge.id,
      imageId,
      collectionId: challenge.collectionId,
      userId: transaction.fromAccountId,
      backfilled: true,
    });
  }
  if (!write || rows.length === 0) return rows.length;
  const inserted = await kyselyWrite
    .insertInto('ChallengeEntryFee')
    .values(rows)
    .onConflict((oc) => oc.columns(['challengeId', 'imageId']).doNothing())
    .executeTakeFirst();
  return Number(inserted.numInsertedOrUpdatedRows ?? 0);
}
