/**
 * Entry-fee reconcile for user challenges: lists every entry fee paid in full whose entry is not in
 * the challenge's collection, and backfills the paid-entry records for fees charged before the
 * ChallengeEntryFee table existed. Reads the Buzz ledger and the database; writes nothing unless
 * `--backfill --write` is given, and never moves Buzz or changes a prize pool.
 *
 *   pnpm exec tsx --env-file=.env scripts/challenge-entry-fee-reconcile.ts            # list candidates (CSV)
 *   pnpm exec tsx --env-file=.env scripts/challenge-entry-fee-reconcile.ts --backfill # count the backfill
 *   pnpm exec tsx --env-file=.env scripts/challenge-entry-fee-reconcile.ts --backfill --write
 *
 * Verdicts (see EntryFeeVerdict): charge-threw, paid-never-entered, withdrawn, cannot-tell. A
 * candidate is not an orphan until a withdrawal is ruled out; acting on one is a separate decision.
 * Order around a deploy: migration 20280111120000_challenge_entry_fee, then the deploy. Run
 * `--backfill --write` after the migration and again once no old pods remain; prize pools do not
 * depend on it, the withdrawal verdicts do.
 */
import {
  backfillChallengeEntryFees,
  getEntryFeeChallenges,
  scanChallengeEntryFees,
} from '~/server/services/challenge-entry-fee-reconcile.service';

const args = new Set(process.argv.slice(2));

async function main() {
  const challenges = (await getEntryFeeChallenges()).flatMap((c) =>
    c.collectionId == null ? [] : [{ ...c, collectionId: c.collectionId }]
  );
  if (args.has('--backfill')) {
    const write = args.has('--write');
    let total = 0;
    for (const challenge of challenges)
      total += await backfillChallengeEntryFees(challenge, { write });
    console.error(
      `${write ? 'inserted' : 'would insert'} ${total} paid records over ${
        challenges.length
      } challenges`
    );
    return;
  }
  console.log(
    'challengeId,challengeStatus,collectionId,imageId,userId,houseTransactionId,poolTransactionId,verdict,withdrawal'
  );
  let count = 0;
  for (const challenge of challenges) {
    for (const c of await scanChallengeEntryFees(challenge)) {
      count++;
      console.log(
        [
          c.challengeId,
          c.challengeStatus,
          c.collectionId,
          c.imageId,
          c.userId ?? '',
          c.houseTransactionId,
          c.poolTransactionId,
          c.verdict,
          c.withdrawal,
        ].join(',')
      );
    }
  }
  console.error(`${count} candidates over ${challenges.length} challenges`);
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  }
);
