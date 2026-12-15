import { dbWrite } from '~/server/db/client';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import { logToAxiom } from '~/server/logging/client';

/**
 * A paid placement counts toward the Buzz counter on the content it sits on.
 *
 * Agreed by Justin, Ellie and Luis in the 2026-08-12 review for stickers — a
 * placement reads as a pseudo-tip, and the counter people already look at should
 * say so — and widened by Justin the same day to every surface. A sticker and a
 * remix entry are the same act from the counter's point of view: someone paid to
 * be on this image. The whole `amount` counts, not the owner's share of it;
 * Justin's own example was two 200⚡ stickers taking a counter from 13 to 413.
 *
 * **Accepted placements only** (Justin, 2026-08-12). A decline counts nothing
 * whatever it pays: most leave a non-refundable fee with the owner, some waive
 * it entirely, and neither moves this number. That is the one place the counter
 * is not "Buzz the creator received", and it is deliberate — counting declines
 * would grow it fastest for a creator who refuses everything. What it means
 * instead is *what people paid to be on this image*.
 *
 * **Never reversed.** Every path that takes a *live* placement down — owner
 * removal past its lock, a moderator takedown, a cosmetic takedown — moves no
 * money back, so there is nothing to take off the counter, and a counter that
 * fell would read as the creator losing Buzz they still hold.
 *
 * It lands on the image's `tippedAmount`, the metric the tip button's Buzz is
 * counted in and the one every image surface reads, and only there (Justin,
 * 2026-12-15): not `tippedCount`, not the owner's or placer's user metrics.
 *
 * **The event-engine does the counting**, from an `Outbox` row this sweep writes
 * in the same transaction that stamps the placements counted (handler:
 * `apps/event-engine/src/handlers/outbox/placement.ts`). That engine handler
 * must be deployed before `placement-metric-sweep` is turned on: the engine
 * drains an Outbox row no handler claims, so an older engine would drop rows
 * whose placements are already stamped.
 */

export const PLACEMENT_COUNTED_EVENT = 'placement.counted';

/**
 * How long a claim stands before another run may take the row back.
 *
 * The recovery window for a process that claimed rows and died before it could
 * stamp them. Not load-bearing for correctness: every stamp is fenced on the exact
 * claim timestamp it was handed, so a run that outlived its claim stamps nothing
 * and writes no Outbox row.
 */
const CLAIM_RETRY_MS = 15 * 60 * 1000;

/**
 * How many times a row may be claimed before the sweep leaves it alone.
 *
 * A group whose transaction fails identically on every retry would otherwise sit
 * at the head of the oldest-first queue forever and starve the backlog behind it.
 * Past the ceiling the row is reported and skipped rather than retried.
 */
const MAX_CLAIM_ATTEMPTS = 10;

/**
 * Stamps one (image, placer) group counted and hands its Buzz to the engine, atomically.
 *
 * Fenced on the lease: rows another run has taken over are not stamped, and the
 * Outbox row carries only the Buzz of the rows this run did stamp.
 */
async function countGroup({
  imageId,
  placerId,
  ids,
  lease,
}: {
  imageId: number;
  placerId: number;
  ids: number[];
  lease: Date;
}) {
  return dbWrite.$transaction(async (tx) => {
    const at = new Date();
    const stamped = await tx.placement.updateManyAndReturn({
      where: { id: { in: ids }, metricCountedAt: null, metricClaimedAt: lease },
      data: { metricCountedAt: at },
      select: { id: true, amount: true },
    });
    const amount = stamped.reduce((total, row) => total + row.amount, 0);

    if (amount > 0)
      await tx.outbox.create({
        data: {
          event: PLACEMENT_COUNTED_EVENT,
          entityType: 'Image',
          entityId: imageId,
          details: {
            placerId,
            amount,
            at: at.toISOString(),
            placementIds: stamped.map((row) => row.id),
          },
        },
      });

    return { counted: stamped.length, amount };
  });
}

/**
 * The durable path: count every placement that reached `approved` and never made
 * it onto the counter.
 *
 * Why a sweep over Postgres rather than CDC on `Placement`: the property that
 * makes this correct is a column on the row, and it needs no publication
 * membership, no `REPLICA IDENTITY FULL`, and no handler that has to tell a
 * `pending → approved` transition from the four paths that write `removed`.
 * Getting that wrong makes a counter that decrements, which is the one thing it
 * must never do. It also reaches placements approved before it existed.
 *
 * **The claim is a lease, and every stamp carries its token.** Two sweeps can run
 * at once — the job lock fails open when Redis is unavailable, and `?noCheck=1`
 * bypasses it — so `FOR UPDATE SKIP LOCKED` plus the claim predicate makes them
 * take disjoint sets. A run that dies between claiming and stamping leaves rows
 * claimed, and they are retried once the claim goes stale.
 *
 * **One Outbox row per (image, placer), not per placement**, because the metric
 * pipeline's dedupe key is (entity, metric, user, second) with no value in it, so
 * two events for the same image and placer inside one second collapse and the
 * second payment disappears.
 *
 * `alreadyEmitted` carries that guarantee *across* calls within one run: the
 * grouping is per page and the job drains up to ten pages back to back, so a
 * group split by a page boundary would be counted twice within the same second.
 * Such a group has its claim RELEASED rather than merely skipped — left claimed it
 * would sit out the whole stale window for a collision the next tick cannot have.
 *
 * Never throws for one bad group: its rows keep their claim and come back when it
 * goes stale.
 */
export async function sweepUncountedPlacements({
  limit = 100,
  alreadyEmitted,
}: { limit?: number; alreadyEmitted?: Set<string> } = {}) {
  const idle = { considered: 0, counted: 0, amount: 0, deferred: 0, skipped: false };

  // Default-off. Turn it on only once the event-engine handler for
  // `placement.counted` is live (see the header). Before this sweep counted
  // through the Outbox, no placement had ever reached the counter, including the
  // few the column's migration stamped, so there is no earlier count to protect
  // and no backfill to re-run first.
  if (!(await isFlipt(FLIPT_FEATURE_FLAGS.PLACEMENT_METRIC_SWEEP)))
    return { ...idle, skipped: true };

  const staleBefore = new Date(Date.now() - CLAIM_RETRY_MS);

  /**
   * `removed` is countable because those placements were approved first — the
   * money moved — and the counter counts the approval and never reverses.
   *
   * **But `removed` alone is not that set.** All three `removeBy*` settle
   * actions are also driven straight from `pending`: a moderator suspending an
   * abusive placer runs `removePlacementsByUser` over their pending rows, whose
   * escrow is *forfeited* — no owner is paid and nothing was ever live.
   * Counting those would make moderating abuse inflate the counter on the images
   * it targeted, and it breaks the "accepted placements only" rule above.
   * `takenDownAt` is the discriminator: only a takedown of an already-settled
   * placement sets it.
   */
  const claimed = await dbWrite.$queryRaw<
    {
      id: number;
      targetId: number;
      placerId: number;
      amount: number;
      metricClaimedAt: Date;
      metricAttempts: number;
    }[]
  >`
    WITH candidate AS (
      SELECT id
      FROM "Placement"
      WHERE "metricCountedAt" IS NULL
        AND "targetType" = 'image'
        AND "resolvedAt" IS NOT NULL
        AND (status = 'approved' OR (status = 'removed' AND "takenDownAt" IS NOT NULL))
        AND ("metricClaimedAt" IS NULL OR "metricClaimedAt" < ${staleBefore})
        AND "metricAttempts" < ${MAX_CLAIM_ATTEMPTS}
      ORDER BY "resolvedAt" ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE "Placement" p
    SET "metricClaimedAt" = now(), "metricAttempts" = p."metricAttempts" + 1
    FROM candidate c
    WHERE p.id = c.id
    RETURNING p.id, p."targetId", p."placerId", p.amount, p."metricClaimedAt", p."metricAttempts"
  `;

  if (!claimed.length) return idle;

  // One statement, so `now()` is the transaction timestamp and every row in the
  // page carries the same value. That is the lease token every stamp is fenced on.
  const lease = claimed[0].metricClaimedAt;

  const groups = new Map<
    string,
    { key: string; imageId: number; placerId: number; ids: number[]; attempts: number }
  >();

  for (const row of claimed) {
    const key = `${row.targetId}:${row.placerId}`;
    const group = groups.get(key) ?? {
      key,
      imageId: row.targetId,
      placerId: row.placerId,
      ids: [],
      attempts: 0,
    };
    group.ids.push(row.id);
    group.attempts = Math.max(group.attempts, row.metricAttempts);
    groups.set(key, group);
  }

  let counted = 0;
  let amount = 0;
  const deferredIds: number[] = [];

  for (const group of groups.values()) {
    if (alreadyEmitted?.has(group.key)) {
      deferredIds.push(...group.ids);
      continue;
    }

    try {
      const result = await countGroup({ ...group, lease });
      if (result.amount > 0) alreadyEmitted?.add(group.key);
      counted += result.counted;
      amount += result.amount;
    } catch (error) {
      logToAxiom({
        name: 'placement-metrics',
        type: 'error',
        message: 'could not count a placement group onto the image buzz counter',
        imageId: group.imageId,
        placerId: group.placerId,
        placementIds: group.ids,
        attempts: group.attempts,
        // Named so a poisoned row is visible before it is abandoned rather than
        // after: past the ceiling the claim stops selecting it entirely, and the
        // only remaining symptom is a counter that is quietly short.
        abandonedAfterThis: group.attempts >= MAX_CLAIM_ATTEMPTS,
        error: (error as Error).message,
      });
    }
  }

  // Handed straight back, so the next tick sees them. Their only problem was
  // arriving in the same run as a group that has already been counted.
  if (deferredIds.length)
    await dbWrite.placement.updateMany({
      // Fenced for the same reason the stamp is: releasing a claim we no longer
      // hold would hand rows another run is actively counting to a third one.
      where: { id: { in: deferredIds }, metricCountedAt: null, metricClaimedAt: lease },
      // The attempt is given back with the claim. A deferred row was never
      // tried, and letting deferrals burn the ceiling would abandon a group whose
      // only fault is being large enough to span pages ten times.
      data: { metricClaimedAt: null, metricAttempts: { decrement: 1 } },
    });

  return {
    considered: claimed.length,
    counted,
    amount,
    deferred: deferredIds.length,
    skipped: false,
  };
}

/**
 * How many placements the sweep has given up on.
 *
 * The attempt ceiling is what keeps one poisoned row from starving the queue,
 * and the cost of it is that a row past it is never counted. This is what makes
 * the loss visible: past it the claim stops selecting these rows entirely, so
 * without a count the counter is quietly short by an unknown amount forever.
 */
export async function countAbandonedPlacements() {
  return dbWrite.placement.count({
    where: { metricCountedAt: null, metricAttempts: { gte: MAX_CLAIM_ATTEMPTS } },
  });
}
