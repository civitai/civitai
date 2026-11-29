/**
 * Alerts when the daily-challenge pipeline has silently stopped producing challenges.
 *
 * Replaces two Retool Workflows ("Daily Challenge Not Prepared" / "Not Started") that watched the same
 * two conditions. Their SQL is ported; their delivery is not — they paged PagerDuty, which this repo has
 * no integration for, and their Discord block was orphaned in the graph so it never fired.
 *
 * It also alerts on ended challenges that completion keeps failing on or has never claimed, of any
 * source: those hold winners' and entrants' Buzz, and the per-failure Axiom error alone let one
 * challenge fail 398 times unnoticed (#3686).
 *
 * The gap this covers is specifically the SILENT one. `createJob` already reports a *thrown* failure to
 * Axiom and `jobErrorsCounter`, but the challenge jobs' common failure is a no-op — an early return, a
 * date that quietly failed inside a batch, or a job that was never invoked — and none of those raise.
 */

import { notifyModAlert } from '~/server/common/mod-alert';
import { dbRead } from '~/server/db/client';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import {
  COMPLETION_ALERT_AFTER_ATTEMPTS,
  completionRetryAt,
  OWED_REVIEW_GRACE_HOURS,
} from '~/server/games/daily-challenge/challenge-helpers';
import { createJob } from '~/server/jobs/job';
import { logToAxiom } from '~/server/logging/client';
import { createLogger } from '~/utils/logging';

const log = createLogger('jobs:challenge-health-check', 'yellow');

const UPCOMING_WINDOW_HOURS = 48;

// Must exceed the 24h challenge cadence. This job shares the 00:00 tick with `challenge-activation`,
// so the incoming challenge is still `Scheduled` while the outgoing one's `startsAt` is already
// *exactly* 24h old — under a 24h window neither answers, which false-alarmed daily 2026-08-28..31.
const RECENT_WINDOW_HOURS = 26;

// A challenge that started and has since finished still answers "did one start" — the outgoing one
// is often mid-completion at the handover. `Scheduled` stays out: past its own `startsAt`, that IS
// the failure being watched for.
const STARTED_STATUSES = ['Active', 'Completing', 'Completed'];

type HealthRow = {
  hasUpcoming: boolean;
  hasRecent: boolean;
  nextScheduledAt: Date | null;
  lastActivatedAt: Date | null;
};

async function readChallengeHealth() {
  const [row] = await dbRead.$queryRaw<HealthRow[]>`
    SELECT
      EXISTS (
        SELECT 1 FROM "Challenge"
        WHERE status = 'Scheduled' AND source = 'System'
          AND "startsAt" > now()
          AND "startsAt" < now() + (${UPCOMING_WINDOW_HOURS} || ' hours')::interval
      ) AS "hasUpcoming",
      EXISTS (
        SELECT 1 FROM "Challenge"
        WHERE status::text = ANY(${STARTED_STATUSES}::text[]) AND source = 'System'
          AND "startsAt" <= now()
          AND "startsAt" > now() - (${RECENT_WINDOW_HOURS} || ' hours')::interval
      ) AS "hasRecent",
      (
        SELECT min("startsAt") FROM "Challenge"
        WHERE status = 'Scheduled' AND source = 'System' AND "startsAt" > now()
      ) AS "nextScheduledAt",
      (
        SELECT max("startsAt") FROM "Challenge"
        WHERE status::text = ANY(${STARTED_STATUSES}::text[]) AND source = 'System'
          AND "startsAt" <= now()
      ) AS "lastActivatedAt"
  `;

  return row;
}

// Past the owed-review grace (getEndedActiveChallengesFromDb) plus two hourly completion runs: an
// ended challenge still Active this long has not been claimed by any of them.
const UNCLAIMED_AFTER_HOURS = OWED_REVIEW_GRACE_HOURS + 2;
const LISTED = 10;

type CompletionRow = {
  id: number;
  status: string;
  attempts: number | null;
  lastAttemptAt: string | null;
};

/** Ended challenges, of any source, that completion keeps failing on or has never claimed. */
async function readStuckCompletions() {
  const failing = await dbRead.$queryRaw<CompletionRow[]>`
    SELECT id, status::text AS status,
      LEAST((metadata->'completion'->>'attempts')::numeric, 1000000)::int AS attempts,
      metadata->'completion'->>'lastAttemptAt' AS "lastAttemptAt"
    FROM "Challenge"
    WHERE status IN ('Active', 'Completing')
      AND jsonb_typeof(metadata->'completion'->'attempts') = 'number'
      AND (metadata->'completion'->>'attempts')::numeric >= ${COMPLETION_ALERT_AFTER_ATTEMPTS}
    ORDER BY id
    LIMIT ${LISTED + 1}
  `;
  const unclaimed = await dbRead.$queryRaw<{ id: number }[]>`
    SELECT id FROM "Challenge"
    WHERE status = 'Active'
      AND "endsAt" < now() - (${UNCLAIMED_AFTER_HOURS} || ' hours')::interval
    ORDER BY id
    LIMIT ${LISTED + 1}
  `;
  return { failing, unclaimed };
}

const listIds = (ids: number[]) =>
  ids.slice(0, LISTED).join(', ') + (ids.length > LISTED ? ` and more` : '');

async function checkChallengeHealth() {
  // A disabled platform makes both producing jobs no-op by design, so paging on it is noise. It is
  // still the likeliest explanation for an empty schedule, so it goes to Axiom to be findable.
  if (!(await isFlipt(FLIPT_FEATURE_FLAGS.CHALLENGE_PLATFORM_ENABLED))) {
    log('Challenge platform disabled, skipping health check');
    logToAxiom({
      type: 'info',
      name: 'challenge-health-check',
      message: 'Skipped: CHALLENGE_PLATFORM_ENABLED is off',
    });
    return { skipped: true as const };
  }

  const health = await readChallengeHealth();
  const stuck = await readStuckCompletions();
  const failures: string[] = [];

  if (stuck.failing.length) {
    const lines = stuck.failing.slice(0, LISTED).map((row) => {
      const attempts = row.attempts ?? COMPLETION_ALERT_AFTER_ATTEMPTS;
      const retryAt = row.lastAttemptAt ? completionRetryAt(row.lastAttemptAt, attempts) : 0;
      return `#${row.id} (${row.status}, ${attempts} attempts, next retry ${
        retryAt ? new Date(retryAt).toISOString() : 'next run'
      })`;
    });
    failures.push(
      `**Completion failing** — needs a human. Winner-pick has failed ${COMPLETION_ALERT_AFTER_ATTEMPTS}+ times on: ` +
        lines.join('; ') +
        (stuck.failing.length > LISTED ? ' and more' : '') +
        `. The \`challenge-completion\` errors in Axiom carry the cause; End challenge on a stale Completing challenge retries it now.`
    );
  }

  if (stuck.unclaimed.length) {
    failures.push(
      `**Not completed** — ended more than ${UNCLAIMED_AFTER_HOURS}h ago and still Active: ` +
        listIds(stuck.unclaimed.map((row) => row.id)) +
        `. Check \`challenge-completion\` (0 * * * *): its claim may be failing.`
    );
  }

  if (!health.hasUpcoming) {
    failures.push(
      `**Not prepared** — no \`Scheduled\` system challenge starts in the next ${UPCOMING_WINDOW_HOURS}h. ` +
        `Check \`challenge-auto-queue\` (0 6 * * *) and \`daily-challenge-setup\` (0 22 * * *). ` +
        `Next scheduled: ${health.nextScheduledAt?.toISOString() ?? 'none at all'}.`
    );
  }

  if (!health.hasRecent) {
    failures.push(
      `**Not started** — no system challenge began in the last ${RECENT_WINDOW_HOURS}h. ` +
        `Check \`challenge-activation\` (0 * * * *). ` +
        `Last activated: ${health.lastActivatedAt?.toISOString() ?? 'never'}.`
    );
  }

  if (!failures.length) {
    log('Challenge pipeline healthy');
    return { healthy: true as const, ...health };
  }

  log(`Challenge pipeline unhealthy: ${failures.length} condition(s)`);

  logToAxiom({
    type: 'warning',
    name: 'challenge-health-check',
    details: {
      hasUpcoming: health.hasUpcoming,
      hasRecent: health.hasRecent,
      nextScheduledAt: health.nextScheduledAt?.toISOString() ?? null,
      lastActivatedAt: health.lastActivatedAt?.toISOString() ?? null,
    },
    message: failures.join(' | '),
    payload: {
      completionFailingIds: stuck.failing.map((row) => row.id),
      unclaimedIds: stuck.unclaimed.map((row) => row.id),
    },
  });

  const delivery = await notifyModAlert(
    `🚨 Daily challenge pipeline — ${failures.length} check(s) failing`,
    failures.join('\n\n')
  );
  if (delivery !== 'delivered') {
    logToAxiom({
      type: 'error',
      name: 'challenge-health-check',
      message: `Mod alert not delivered: ${delivery}`,
    });
  }

  return { healthy: false as const, failures: failures.length, ...health };
}

export const challengeHealthCheckJob = createJob(
  'challenge-health-check',
  '0 */6 * * *',
  checkChallengeHealth
);

export { checkChallengeHealth };
