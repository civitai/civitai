import { sql, type Kysely } from 'kysely';
import { utc } from '@civitai/db/kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { readWithoutJit, REFERENCE_SOURCE, REFERENCE_STATUS } from '@civitai/db/knights';
import { servableImageForSweeps } from '../image-gate';
import { HARVEST, HARVEST_JOB_MARKER, type RetireConfig } from './config';
import { takeAgreementIntake } from './agreement-intake.service';
import { reviewProbation, type ProbationReview } from './probation.service';

const DAY_MS = 86_400_000;

/**
 * The harvest job: retires references whose image no longer stands at their answer, reviews probation checks, and,
 * while probation checks are served (`probationShare` above 0), takes in agreement verdicts, each claiming its image
 * for good. It takes in no moderator rulings.
 */
export async function runHarvestJob(
  db: Kysely<DB>,
  { now, probationShare = 0 }: { now: Date; probationShare?: number }
): Promise<{ retired: number; probation: ProbationReview; agreementAdded: number }> {
  const retired = await retireStale(db, now);
  // Reviewed before the intake, so a level whose references were just retired refills in the same run.
  const probation = await reviewProbation(db, { now });
  const { added } = probationShare > 0 ? await takeAgreementIntake(db, { now }) : { added: 0 };
  await db
    .insertInto('KnightsHarvestCursor')
    .values({ name: HARVEST_JOB_MARKER, lastActivityId: 0, updatedAt: utc(now) })
    .onConflict((oc) => oc.column('name').doUpdateSet({ updatedAt: utc(now) }))
    .execute();
  return { retired, probation, agreementAdded: added };
}

const LIVE_STATUSES = [
  REFERENCE_STATUS.active,
  REFERENCE_STATUS.pending,
  REFERENCE_STATUS.probation,
];

/**
 * Retires the fresh items past their age, then every live non-core item whose image no longer stands at its answer.
 * The image check runs on `retireGateChunk` reference ids at a time: under an OR with the age test, the planner hashed
 * every Image and Post through the gate instead of probing each reference's image.
 */
export async function retireStale(
  db: Kysely<DB>,
  now: Date,
  config: RetireConfig = HARVEST
): Promise<number> {
  const agedOut = new Date(now.getTime() - config.freshMaxAgeDays * DAY_MS);
  const retire = (trx: Kysely<DB>) =>
    trx
      .updateTable('KnightsReferenceImage')
      .set({ status: REFERENCE_STATUS.retired, updatedAt: utc(now) })
      .where('status', 'in', LIVE_STATUSES);
  // A mod-confirmed check has no TTL: it leaves by the pool cap, Knights' failures, or its image moving off its level.
  const aged = await retire(db)
    .where('source', 'not in', [REFERENCE_SOURCE.core, REFERENCE_SOURCE.inquisitor])
    .where('harvestedAt', '<', utc(agedOut))
    .executeTakeFirst();
  let retired = Number(aged.numUpdatedRows);

  const live = await db
    .selectFrom('KnightsReferenceImage')
    .select(['id', 'answer'])
    .where('status', 'in', LIVE_STATUSES)
    .where('source', '!=', REFERENCE_SOURCE.core)
    .orderBy('id')
    .execute();
  for (let at = 0; at < live.length; at += config.retireGateChunk) {
    const refs = live.slice(at, at + config.retireGateChunk);
    const chunk = refs.map((r) => r.id);
    const standing = await readWithoutJit(db, (trx) =>
      trx
        .selectFrom('KnightsReferenceImage as r')
        .innerJoin('Image as img', 'img.id', 'r.imageId')
        .innerJoin('Post as p', 'p.id', 'img.postId')
        .select('r.id')
        .where('r.id', '=', sql<number>`any(${chunk}::int[])`)
        .whereRef(sql`"img"."nsfwLevel"::text`, '=', 'r.answer')
        .where('img.nsfwLevelLocked', '=', true)
        .where(servableImageForSweeps)
        .execute()
    );
    const stands = new Set(standing.map((r) => r.id));
    const gone = refs.filter((r) => !stands.has(r.id));
    if (gone.length === 0) continue;
    // Matched on the answer the gate read judged, and never core: a reference converted to core or re-confirmed at
    // another answer since that read is left alone, as the single statement's re-check did.
    const result = await retire(db)
      .where('source', '!=', REFERENCE_SOURCE.core)
      .where(
        sql<boolean>`("id", "answer") IN (SELECT * FROM unnest(${gone.map(
          (r) => r.id
        )}::int[], ${gone.map((r) => r.answer)}::text[]))`
      )
      .executeTakeFirst();
    retired += Number(result.numUpdatedRows);
  }
  return retired;
}
