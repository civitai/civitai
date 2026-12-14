import { AUTO_FEATURE_JOB_DATE_KEY } from '~/server/common/auto-feature';
import { notifyModAlert } from '~/server/common/mod-alert';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import { logToAxiom } from '~/server/logging/client';
import { REDIS_KEYS, redis } from '~/server/redis/client';
import { runAutoFeatureImages } from '~/server/services/auto-feature-images.service';
import { createJob, getJobDate } from './job';

// Wakes hourly but fires on the cadence in the home block's `autoFeature.intervalHours`, so the
// rate can be changed without a deploy. Default-off: isFlipt is false for an unknown flag or an
// unreachable Flipt, and the config's own `dryRun` defaults on, so two switches have to be
// thrown before this writes anything.
export const autoFeatureImages = createJob('auto-feature-images', '20 * * * *', async () => {
  if (!(await isFlipt(FLIPT_FEATURE_FLAGS.AUTO_FEATURE_IMAGES))) return { reason: 'flag-off' };

  const [lastRun, setLastRun] = await getJobDate(AUTO_FEATURE_JOB_DATE_KEY);
  const result = await runAutoFeatureImages({ lastRun });
  // The flag being on is a statement of intent, so every bail below it is a fault rather than an
  // off switch — and each one is otherwise indistinguishable from the job working. A missing config
  // went unnoticed for three days once. `interval-not-elapsed` is the one that means "working",
  // which caps this at the cron's 24/day.
  if ('reason' in result && result.reason !== 'interval-not-elapsed')
    logToAxiom({ type: 'job-misconfigured', name: 'auto-feature-images', reason: result.reason });
  // Only a run that got as far as scoring counts as a run; a config or eligibility miss must not
  // push the next attempt an interval away.
  if ('picked' in result) await setLastRun();

  // What the caps did with this run. `job-summary` is the existing vocabulary for this
  // (`image-ingestion.ts`), and it is emitted on EVERY run rather than only a short one: a healthy
  // run and a dead job must not produce the same evidence.
  //
  // ⚠️ It cannot detect the job not running at all — the 79-hour silence in August emitted nothing
  // from anywhere, and nothing logged from inside a run ever will. `auto-feature-health-check.ts`
  // covers that from outside, by reading this job's output rather than instrumenting it.
  if ('picked' in result)
    logToAxiom({
      type: 'job-summary',
      name: 'auto-feature-images',
      target: result.target,
      picked: result.picked,
      scored: result.scored,
      candidates: result.candidates,
      blockedByRunCap: result.blocked.creatorRun,
      blockedByCreatorCap: result.blocked.creatorWindow,
      blockedByCollectionCap: result.blocked.collectionWindow,
      payload: {
        gate: result.gate,
        excluded: result.excluded,
        exclusionFlag: result.exclusionFlag,
        selector: result.selector,
      },
    });

  await trackSelectorZeroRuns(result);
  return result;
});

type RunResult = Awaited<ReturnType<typeof runAutoFeatureImages>>;
const ZERO_RUNS_TTL_SECONDS = 7 * 24 * 60 * 60;

/**
 * Pages when two live selector runs in a row had candidates and the selector removed every one.
 * Any other live run resets the count. Runs that skipped (a Qdrant failure is its own
 * `job-misconfigured` signal), dry runs and killed runs leave it alone; caps or an empty window
 * picking nothing never count.
 */
export async function trackSelectorZeroRuns(
  result: RunResult,
  deps = {
    incr: async () => {
      const key = REDIS_KEYS.HOMEBLOCKS.AUTO_FEATURE_SELECTOR_ZERO_RUNS;
      const n = await redis.incrBy(key, 1);
      await redis.expire(key, ZERO_RUNS_TTL_SECONDS);
      return n;
    },
    reset: () => redis.del(REDIS_KEYS.HOMEBLOCKS.AUTO_FEATURE_SELECTOR_ZERO_RUNS),
    page: notifyModAlert,
  }
) {
  if (!('picked' in result)) return;
  const { selector } = result;
  if (selector.status !== 'ran' || selector.dryRun) return;
  if (!(selector.before > 0 && selector.after === 0)) {
    await deps.reset();
    return;
  }
  const n = await deps.incr();
  if (n !== 2) return;
  const outcome = await deps.page(
    'Auto-feature: the curation selector removed every candidate twice',
    `Two consecutive live auto-feature runs had candidates and the curation selector removed all ` +
      `of them (last run: ${selector.before} in, ${selector.gateFailed} gate-failed, ` +
      `${selector.noVector} without a vector, ${selector.preempted} pre-empted).`
  );
  if (outcome !== 'delivered')
    logToAxiom({ type: 'error', name: 'auto-feature-selector-page', outcome });
}
