import { Prisma } from '@prisma/client';
import { notifyModAlert } from '~/server/common/mod-alert';
import { dbWrite } from '~/server/db/client';
import { FLIPT_FEATURE_FLAGS, getFliptVariant, isFlipt } from '~/server/flipt/client';
import { alertText } from '~/server/jobs/purge-replaced-files';
import { logToAxiom } from '~/server/logging/client';
import {
  markGroupPurged,
  mergeMetadata,
  purgeStoredObject,
  type Quarantine,
  TRAINING_DUE,
  TRAINING_PURGE_DAYS,
  trainingClockSql,
  trainingDueSql,
  writeMark,
} from '~/server/services/stored-object-purge.service';
import { getTrainingQuarantine } from '~/utils/s3-utils';
import { createJob } from './job';

const logJob = (data: MixedObject) => {
  logToAxiom({ name: 'delete-old-training-data', type: 'error', ...data }, 'webhooks');
};

type OldTrainingRow = { id: number; url: string; purgeAttempts: number | null };

/**
 * When the caller ABANDONS the trigger request — the client-side timeout itself.
 *
 * The external scheduler holds the trigger request open under that timeout and retries a fixed
 * number of times when it fires. Observed in production over several consecutive days: the request
 * is abandoned just under an hour in, and the next attempt POSTs about a minute later.
 *
 * 🔴 THIS IS THE CUT, NOT THE RETRY'S POST, AND THE DIFFERENCE IS WHY THE FLOOR BELOW IS A MULTIPLE
 * RATHER THAN A BARE `>`. The moment that actually matters is the retry's POST, which lands at the
 * cut plus the caller's own retry backoff. That backoff is RANDOMISED, not fixed: about a minute
 * is what has been observed, and the band's low end is shorter. No literal is given for it here on
 * purpose — the floor below does not need one, and inventing one is how the last two drafts of
 * that argument went wrong.
 *
 * ⚠ THE CUT IS AN **UNDER**-ESTIMATE OF THAT MOMENT, WHICH FOR A FLOOR IS THE UNSAFE DIRECTION, NOT
 * THE SAFE ONE. An earlier draft of this paragraph called it "a conservative stand-in" — precisely
 * backwards, and self-refuting two lines later. A floor built from a quantity that is strictly
 * EARLIER than the moment it stands for under-constrains: `lock > cut` is satisfied by a lock one
 * second past the cut, which expires before the retry it exists to outlive. The cut is used anyway
 * because it is the one precisely-known quantity here (it is the configured timeout), but it is
 * used WITH a margin for exactly this reason, never on its own.
 *
 * 🔴 WHY THE **FIRST** RETRY AND NOT THE LAST, WHICH IS THE INTUITIVE ANSWER AND IS WRONG. Today
 * four attempts run per trigger, so it is tempting to size against the whole ladder. But a retry
 * that finds the lock held gets `{ ok: true, error: 'Job already running' }` with status **200**,
 * and the caller treats a 2xx as success — so that retry does not fail, and a caller that did not
 * fail does not retry again. **The first suppressed retry ENDS the ladder.** Sizing against the
 * last of four is sizing against attempts that only exist while the bug does.
 *
 * Exported so the lock below is sized against something checkable instead of being a bare literal.
 *
 * 🔴 THIS IS A PROPERTY OF THE SCHEDULER'S CONFIGURATION, NOT OF THIS JOB. Raising that
 * client-side timeout moves this moment later, and the lock has to be re-argued rather than
 * silently left behind.
 */
export const DELETE_OLD_TRAINING_DATA_CALLER_CUT_SECONDS = 60 * 60;

/**
 * How long this job may hold its run lock, overriding `createJob`'s five-minute default.
 *
 * WHY AN OVERRIDE AT ALL. This job walks the whole outstanding set of expired training-data files
 * serially — one object delete plus one row update per file, each awaited — and no pass has been
 * observed to finish inside the caller's timeout. At the inherited 300s the lock lapses a few
 * minutes in, so each of the caller's retries acquires it and starts a second, third and fourth
 * concurrent pass over the same rows, re-issuing deletes the earlier passes are still working
 * through. That is not hypothetical: it is the steady state this constant was added to end.
 *
 * 🔴 THE PROPERTY THIS FIX ACTUALLY RESTS ON, NAMED BECAUSE NO VALUE HERE CAN SUPPLY IT. The route
 * releases the lock in a `finally`, so the hold is `min(pass duration, this value, pod lifetime)` —
 * this number can shorten a hold, never extend one past the end of the run. The fix therefore works
 * only if THE PASS IS STILL RUNNING when the first retry POSTs. That is measured, not assumed:
 * every attempt observed ran the full timeout and was cut by the caller rather than finishing, and
 * the next attempt POSTs about a minute after the cut. If this job ever becomes fast enough to
 * finish inside the caller's timeout, the lock stops being the mitigation and stops being needed —
 * in that order. Do not read a large value here as covering that case; nothing here covers it.
 *
 * WHY IT DOES NOT WORK WITHOUT `keepLockOnDisconnect`. The run-jobs route's close handler releases
 * the lock the moment the caller hangs up (`createDisconnectHandler`). A pass that outlives the
 * caller's timeout loses its socket first and its lock with it, so the whole budget below is
 * discarded precisely in the case it was sized for. The two options are one mitigation; either one
 * alone leaves the duplicate passes exactly where they were.
 *
 * 🔴 AND DO NOT "COMPLETE" THIS BY WIRING `checkIfCanceled` INTO THE LOOP. The handler takes no
 * `jobContext` deliberately. A pass that outlives the caller's timeout finishes only because it
 * keeps running past the disconnect; a cancelling version would be killed at every attempt's
 * timeout and — on the evidence above, where no attempt has been seen to finish inside it — would
 * never complete a pass at all. Same reasoning as `process-csam.ts`.
 *
 * WHY THIS VALUE. The floor is the first retry's POST: hold the lock through that one moment and
 * the ladder ends there. Six hours is six times the caller's cut — deliberately far more than the
 * floor needs, for a reason worth stating plainly, because the obvious framing of "headroom
 * against uncertainty" would be false:
 *
 * 🔴 BETWEEN THE FLOOR AND THE CRON PERIOD THE COST OF A LONGER HOLD IS FLAT, NOT RISING. Once the
 * first retry has been answered 200 the caller is done for the day, so NOTHING POSTS again until
 * the next tick 24h later: a hold of two hours and a hold of six block exactly the same set of
 * requests, namely none. So the value is chosen at the top of the flat region rather than the
 * bottom — it absorbs a raised `WebhookTimeoutMinutes` without anyone having to remember this
 * file. ⚠ To be exact about what "absorbs" means here, because two drafts of this sentence got it
 * wrong in opposite directions: the answer is that there is NO silent headroom at all. The floor
 * case pins the cut to its own literal before comparing anything, so ANY change to
 * CALLER_CUT_SECONDS reds that test and sends the next person to this paragraph — which is the
 * intent. What the value buys is that the re-argument will usually end in "still fine", not that
 * it can be skipped. (The previous draft said a cut could be raised "as far as three hours"
 * without failing; measured, two hours reds the floor case on the pin. The draft before it said
 * "several-fold" and named no guard at all.) ⚠ An earlier draft of this block asserted the opposite
 * about cost — that a longer hold costs more because an alive-but-wedged run holds it longer. That
 * is false here for the same reason: the wedged run's day has no further caller to block. Do not
 * re-derive it.
 *
 * ⚠ ONE CALLER A LONG HOLD *DOES* TURN AWAY, corrected from an earlier draft of this block that
 * said the escape hatch covers it. A human re-triggering the job from the scheduler's dashboard
 * gets the 200 "Job already running" for as long as the hold lasts: the scheduler builds its
 * trigger URL with `run`, `wait` and its auth token only, so `noCheck` — which would bypass the
 * lock — is NOT on that path. It is reachable only by calling the webhook directly. That is a real
 * cost of a long hold; it is a cost to an OPERATOR retrying by hand, not to the schedule, which is
 * why it does not move the value.
 *
 * The ceiling is the cron period, and that one is real: stay well below 24h so a hold can never
 * reach the next SCHEDULED run. (A pod that dies pays nothing either way — the redis key carries a
 * ~10s TTL refreshed by an in-process interval, so a dead pod's lock lapses within seconds. Which
 * also means a jobs-pod roll inside the window frees the lock and re-enables the ladder for that
 * day; on a fleet shipping several releases a day, expect the occasional day of partial effect.
 * See `JobOptions.keepLockOnDisconnect`.)
 *
 * 🔴 RESIDUAL, STATED SO IT IS NOT MISTAKEN FOR COVERED: a pass that outran the cron period would
 * overlap the NEXT day's run, and no value below that period can close that — a lock long enough
 * to cover it would also block legitimate daily runs. The fix for that case is bounding the work
 * done per pass, not growing this number.
 *
 * The lock stops a retry from starting a second pass only while a pass is still running; a capped
 * pass (DELETE_OLD_TRAINING_DATA_MAX_ROWS_PER_PASS) usually ends well before the caller's cut. A
 * failed purge that writes a mark brings the dataset back only per RETRYABLE_MARKS.
 */
export const DELETE_OLD_TRAINING_DATA_LOCK_SECONDS = 6 * 60 * 60;

/**
 * How many files one pass may delete.
 *
 * 🔴 WHY A CAP EXISTS AT ALL, since the job ran uncapped for years: it ran uncapped while its
 * deletes were FAILING. The routing fix turns a large standing backlog from never-deleting into
 * deleting, and an S3 delete is not reversible on a demand from this job. An uncapped first pass
 * would therefore issue tens of thousands of irreversible deletes, unattended, on a path whose
 * behaviour has never once been observed working in production.
 *
 * ⚠ THE NUMBER IS A CHOICE, NOT A DERIVATION, and saying so is the point. It is a round number
 * picked so that a pass is bounded and the standing backlog drains over weeks rather than in one
 * night, which is what makes the drain READABLE: a capped pass gives a monotone decline you can
 * watch over several days, where one uncapped pass gives a single cliff that tells you nothing if
 * it went wrong. Nothing here derives it from a rate, and no rate has been measured that would.
 * `minor-hash-sweep.ts` caps its own destructive sweep the same way and for the same reason.
 *
 * 🔴 THE ARMING ORDER, WRITTEN DOWN BECAUSE TWO DEFAULT-OFF FLAGS THAT NOBODY RECORDS ARE A TRAP
 * RATHER THAN A SAFEGUARD. Both `training-data-purge` and `training-data-purge-dry-run` default
 * off, so turning ON only the purge goes straight to real deletes — the dry run cannot protect a
 * first pass unless it is turned on FIRST. Deletes also need `deleted-file-purge-delete`; with it
 * off, a pass is a dry run whatever the dry-run flag says, so that flag is the rollback for both
 * purges. `training-data-purge-cap` (a variant whose key is a row count, at most this constant)
 * lowers the cap for one batch without a deploy.
 *
 * 🔴 STEP ZERO, WHICH AN EARLIER DRAFT OF THIS PARAGRAPH OMITTED AND WHICH IS THE ONE THAT BITES:
 * BOTH flags must exist and be flippable before any of the steps below can be taken. `isFlipt`
 * returns false for an UNKNOWN flag, so an undeclared `training-data-purge-dry-run` is
 * indistinguishable from "dry run is off" — an operator would open the console, find only the
 * purge switch, turn it on, and go straight to irreversible deletes on night one. That is exactly
 * the outcome this paragraph exists to prevent, so the paragraph has to name the step.
 *
 * Then: dry-run on, purge on, read one night's output, then dry-run off. What to read, named
 * because a runbook that says "read the output" is not one: the `Finished` line (and the mod
 * alert) carries `eligibleTotal` (the whole backlog, uncapped), `drawn` (the capped sample),
 * `report-only` (drawn rows that would be deleted) and one `report:<reason>` count per reason a
 * row would be marked instead. Project from `report-only`, not from `drawn`, or you project a
 * rate the real pass cannot hit. Each `training purge report-only` line carries the row id and
 * the places it would delete. Skipping a step is a choice someone may make; not
 * knowing there was a step is the failure this paragraph prevents.
 *
 * A consequence worth knowing rather than discovering: a capped pass finishes far inside the
 * caller's timeout, which is exactly the condition under which the run lock above stops being the
 * mitigation — see DELETE_OLD_TRAINING_DATA_LOCK_SECONDS, which says so in those words.
 */
export const DELETE_OLD_TRAINING_DATA_MAX_ROWS_PER_PASS = 2000;

/** The cap for tonight: `training-data-purge-cap`'s variant key when it is a smaller positive count. */
export async function trainingPurgeCap() {
  const n = Number(await getFliptVariant(FLIPT_FEATURE_FLAGS.TRAINING_DATA_PURGE_CAP));
  return Number.isInteger(n) && n > 0 && n < DELETE_OLD_TRAINING_DATA_MAX_ROWS_PER_PASS
    ? n
    : DELETE_OLD_TRAINING_DATA_MAX_ROWS_PER_PASS;
}

/**
 * One pass: draws up to the cap of due datasets at random and purges each through the stored-object
 * purge, copying to `quarantine` first. A dry run deletes and marks nothing.
 */
export async function runTrainingPurge({
  dryRun,
  quarantine,
  cap = DELETE_OLD_TRAINING_DATA_MAX_ROWS_PER_PASS,
}: {
  dryRun: boolean;
  quarantine?: Quarantine;
  cap?: number;
}) {
  if (!dryRun && !quarantine) throw new Error('a training purge that deletes needs a quarantine');
  // The uncapped total beside the capped draw, so the backlog stays readable.
  const [{ total }] = await dbWrite.$queryRaw<{ total: bigint }[]>`
    SELECT count(*) AS total FROM "ModelFile" f
    WHERE f.type = 'Training Data' AND ${trainingDueSql}
  `;
  // Held runs the purge waits on; a forgotten hold shows here.
  const [{ pausedPastDue }] = await dbWrite.$queryRaw<{ pausedPastDue: bigint }[]>`
    SELECT count(DISTINCT mv.id) AS "pausedPastDue"
    FROM "ModelFile" f JOIN "ModelVersion" mv ON mv.id = f."modelVersionId"
    WHERE f.type = 'Training Data' AND f."dataPurged" IS NOT TRUE AND f.visibility != 'Public'
      AND mv."uploadType" = 'Trained' AND mv."trainingStatus" = 'Paused'
      AND ${trainingClockSql} < now() - make_interval(days => ${Prisma.raw(
    String(TRAINING_PURGE_DAYS)
  )})
  `;
  // Random, so rows that stay due by design (shared, held) cannot take every slot each night.
  const oldTraining = await dbWrite.$queryRaw<OldTrainingRow[]>`
    SELECT f.id, f.url, (f.metadata ->> 'purgeAttempts')::int AS "purgeAttempts"
    FROM "ModelFile" f
    WHERE f.type = 'Training Data' AND ${trainingDueSql}
    ORDER BY random()
    LIMIT ${cap}
  `;

  const counts: Record<string, number> = {};
  const count = (key: string) => (counts[key] = (counts[key] ?? 0) + 1);
  const addBytes = (key: string, bytes: number) => (counts[key] = (counts[key] ?? 0) + bytes);
  if (pausedPastDue) counts['paused-past-due'] = Number(pausedPastDue);

  for (const row of oldTraining) {
    try {
      const result = await purgeStoredObject({
        fileId: row.id,
        url: row.url,
        dataPurged: false,
        due: TRAINING_DUE,
        deleteEnabled: !dryRun,
        quarantine,
        log: (entry) => logJob({ type: 'info', message: 'deleting stored object', data: entry }),
      });
      switch (result.outcome) {
        case 'purged':
        case 'already-gone':
          count(result.outcome);
          await markGroupPurged(row.id, result.involved, TRAINING_DUE);
          break;
        case 'held':
        case 'row-changed':
          count(result.outcome);
          break;
        case 'report-only':
          count('report-only');
          // R2 has no quarantine, so the real pass would mark these instead of deleting.
          if (result.wouldDelete.some((p) => p.backend === 'default'))
            count('report:r2-no-quarantine');
          if (result.oversizeBytes) {
            count('report:skipped-oversize-no-copy');
            addBytes('report:oversize-bytes', result.oversizeBytes);
          }
          logJob({
            type: 'info',
            message: 'training purge report-only',
            data: { modelFileId: row.id, wouldDelete: result.wouldDelete },
          });
          break;
        case 'marked':
          if (dryRun) {
            count(`report:${result.reason}`);
            break;
          }
          if (result.liveSharer) {
            // A live file of another type uses the object. The mark is permanent: if that file is deleted
            // later, the dataset comes back only through a moderator retry.
            count('marked:shares-live-file');
            await mergeMetadata(row.id, {
              purgeSkip: 'shares-live-file',
              purgeSkipSharer: result.liveSharer,
            });
          } else if (result.reason === 'needs-locate') {
            // No mark: a needs-locate mark on a live dataset would never be cleared.
            count('needs-locate');
          } else if (result.reason === 'shared') {
            // Something not done still uses the object (some never will be, such as a public dataset);
            // unmarked, it may be drawn again on a later night.
            count('shared');
          } else {
            count(`marked:${await writeMark(row, result.reason)}`);
            if (result.bytes) {
              addBytes('marked:oversize-bytes', result.bytes);
              // One line per kept file, so a later erasure request can be matched against it.
              logJob({
                type: 'info',
                message: 'skipped-oversize-no-copy',
                data: { modelFileId: row.id, bytes: result.bytes },
              });
            }
          }
          break;
      }
    } catch (e) {
      count('error');
      logJob({
        message: `training purge error`,
        data: { modelFileId: row.id, error: (e as Error)?.message },
      });
    }
  }
  return { total: Number(total), drawn: oldTraining.length, counts };
}

export const deleteOldTrainingData = createJob(
  'delete-old-training-data',
  '5 11 * * *',
  async () => {
    // 🔴 DEFAULT-OFF KILL SWITCH, and default-off is the load-bearing half. `isFlipt` returns
    // false for an unknown flag OR an unreachable Flipt, so this job deletes nothing until
    // someone turns it on deliberately — which is what turns "the first release after merge
    // silently starts deleting" into "somebody flips it and watches". It also stays the only
    // stop button for the NEXT run that works WITHOUT a deploy, and that matters here
    // specifically: this app ships from a `release` branch on a cadence the person watching does
    // not control.
    //
    // ⚠ IT CANNOT STOP A PASS ALREADY RUNNING, and an earlier draft of this comment implied it
    // could by calling it "the only stop button" without qualification. It is read once, here;
    // the loop below never re-reads it and takes no `jobContext` (deliberately — see the lock
    // constant). To stop a pass that is already deleting, delete the jobs pod: the run lock's
    // redis key carries a ~10s TTL refreshed in-process, so it lapses within seconds of the pod
    // going away.
    if (!(await isFlipt(FLIPT_FEATURE_FLAGS.TRAINING_DATA_PURGE))) {
      logJob({ type: 'info', message: `Skipped, purge switch is off` });
      return { status: 'ok', skipped: 'disabled' };
    }

    // Resolved once, beside the switch, so a pass cannot change mode halfway through.
    const dryRun =
      (await isFlipt(FLIPT_FEATURE_FLAGS.TRAINING_DATA_PURGE_DRY_RUN)) ||
      !(await isFlipt(FLIPT_FEATURE_FLAGS.DELETED_FILE_PURGE_DELETE));
    const cap = await trainingPurgeCap();
    const quarantine = getTrainingQuarantine();
    if (!dryRun && !quarantine) {
      logJob({ type: 'info', message: `Skipped, quarantine-not-configured` });
      return { status: 'ok', skipped: 'quarantine-not-configured' };
    }

    const { total, drawn, counts } = await runTrainingPurge({ dryRun, quarantine, cap });
    logJob({
      type: 'info',
      message: `Finished`,
      data: { dryRun, drawn, eligibleTotal: total, cap, ...counts },
    });
    if (drawn || counts['paused-past-due']) {
      const text = alertText({ counts, needsPerson: [], needsLocateOverdue: 0 });
      const header = `${dryRun ? 'Dry run, ' : ''}${drawn} of ${total} due drawn`;
      const outcome = await notifyModAlert('Training data: nightly purge', `${header}\n${text}`);
      if (outcome !== 'delivered')
        logJob({ message: 'training purge alert not delivered', data: { outcome } });
    }

    return { status: 'ok', dryRun, drawn };
  },
  // Both of these, or neither: the lock has to be long enough to outlast the caller's retries AND
  // has to survive the disconnect that precedes them. See the two constants above for the sizing
  // argument and for what the held lock costs.
  {
    lockExpiration: DELETE_OLD_TRAINING_DATA_LOCK_SECONDS,
    keepLockOnDisconnect: true,
  }
);
