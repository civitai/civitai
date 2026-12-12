import {
  BUILD_STEP_LABELS,
  isBuildPipelineStep,
} from '~/shared/constants/app-block-build.constants';
import {
  classifyReviewBuildFailure,
  REVIEW_BUILD_MAX_ATTEMPTS,
  reviewBuildFailureOutcome,
  type ReviewBuildFailureClassification,
  type ReviewBuildFailureSource,
} from './review-build-failure';
import type { ReviewBuildFailureRecord, ReviewPreviewDetail } from './publish-request.service';
import {
  recordAppReviewAutodeployEvent,
  type AppReviewAutodeployEvent,
} from '~/server/prom/app-review-autodeploy.metrics';
import type { RedisKeyTemplateSys } from '~/server/redis/client';
import { carriedBuildDigests, type BuildDigestEntry } from '~/shared/utils/app-artifact-digest';
import {
  BUILDING_REVIEW_PREVIEW_STATES,
  STARTED_REVIEW_BUILD_DETAIL_MARK,
  type StoredReviewPreviewState,
} from '~/shared/constants/app-review-preview.constants';

/**
 * The automatic half of the app review flow. A new pending publish request (ZIP submit or git
 * push) notifies the moderators and queues its review preview; queued previews build under a
 * platform-wide cap; a preview that goes live can start the agent code review under a platform-wide
 * daily budget. Every entry point here is best-effort: it never throws into the submit, the build
 * callback or a moderator action that triggered it.
 */

/** Review builds (building + deploying) allowed at once, platform-wide, for automatic starts. */
export const MAX_CONCURRENT_REVIEW_BUILDS = 3;

/**
 * A build slot whose row has not moved for this long is treated as free: a review build whose
 * callback never arrived must not hold a slot forever. Longer than a build plus the apply watcher's
 * whole budget.
 */
export const REVIEW_BUILD_SLOT_STALE_MS = 45 * 60 * 1000;

/** Automatic review builds per submitter per UTC day; past it the preview waits for a moderator. */
export const AUTO_REVIEW_BUILDS_PER_USER_PER_DAY = 20;

/** A test-fixture account's automatic review builds per app slug per UTC day. */
export const AUTO_REVIEW_BUILDS_PER_FIXTURE_SLUG_PER_DAY = 20;

/** A test-fixture account's automatic review builds per UTC day across all its slugs. */
export const AUTO_REVIEW_BUILDS_PER_FIXTURE_PER_DAY = 200;

const AUTO_BUILD_BUDGET_TTL_SECONDS = 26 * 60 * 60;

// Advisory-lock class for the build-slot claim (`pg_advisory_xact_lock(class, 0)`).
const REVIEW_BUILD_SLOT_LOCK_CLASS = 0x72657631;
// Compiled into the statement: Postgres has no parameter form for SET (see free-placement.service).
const REVIEW_BUILD_SLOT_LOCK_TIMEOUT = '3s';

/** Who started a review preview, recorded on the preview detail for the audit trail. */
export type ReviewPreviewActor = { kind: 'moderator'; userId: number } | { kind: 'system' };
export const SYSTEM_REVIEW_ACTOR: ReviewPreviewActor = { kind: 'system' };

const record = (event: AppReviewAutodeployEvent) => recordAppReviewAutodeployEvent(event);

/**
 * The rows that hold a build slot at `now`. The one definition the cap and the panel share.
 *
 * Deliberately NOT limited to pending requests: a request superseded, withdrawn or decided while
 * its review build runs still has that build running, and so does a preview torn down mid-build
 * (no preview any more, its started-build detail kept). Either keeps its slot until the build's
 * callback settles it (releaseSettledBuildSlot) or the stale window passes. An approved row never
 * matches the first arm (its deploy_state carries the production values) and a row that never
 * started a review build never matches the second.
 */
export function buildSlotHolderWhere(now: Date) {
  return {
    deployUpdatedAt: { gt: new Date(now.getTime() - REVIEW_BUILD_SLOT_STALE_MS) },
    OR: [
      { deployState: { in: [...BUILDING_REVIEW_PREVIEW_STATES] } },
      { deployState: null, deployDetail: { contains: STARTED_REVIEW_BUILD_DETAIL_MARK } },
    ],
  };
}

export type ClaimedReviewRequest = {
  id: string;
  slug: string;
  bundleKey: string;
  forgejoCommitSha: string | null;
  /** Carried from the detail the claim replaced (claimCarry). */
  carry: ClaimCarry;
};

/** What a claimed build keeps from the detail it replaces: a passed build, and its attempt number. */
export type ClaimCarry = {
  verifiedSha?: string;
  verifiedAt?: string;
  attempt?: number;
  /** The artifact-digest history of the passed builds (`carriedBuildDigests`). */
  buildDigests?: BuildDigestEntry[];
  nondeterministicBuild?: true;
};

/**
 * What a claim keeps from the detail it replaces. A passed build always survives (the request's
 * source is fixed, so it stays passed). The attempt number survives only an AUTOMATIC claim of a
 * queued retry: a moderator's start begins a fresh attempt.
 */
export function claimCarry(
  previousDetail: string | null | undefined,
  keepAttempt: boolean
): ClaimCarry {
  let prev: Record<string, unknown> = {};
  try {
    const parsed = previousDetail ? JSON.parse(previousDetail) : null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) prev = parsed;
  } catch {
    /* a legacy plain-string detail carries nothing */
  }
  const out: ClaimCarry = {};
  if (typeof prev.verifiedSha === 'string' && /^[0-9a-f]{40}$/.test(prev.verifiedSha)) {
    out.verifiedSha = prev.verifiedSha;
    if (typeof prev.verifiedAt === 'string') out.verifiedAt = prev.verifiedAt;
    // The digest history is a fact about the passed builds, so it goes with them.
    Object.assign(out, carriedBuildDigests(prev));
  }
  if (keepAttempt && Number.isInteger(prev.attempt) && (prev.attempt as number) >= 1) {
    out.attempt = prev.attempt as number;
  }
  return out;
}

export type ReviewBuildSlotClaim =
  | {
      claimed: ClaimedReviewRequest;
      /**
       * `request` claims only: the deploy detail the claim overwrote, read in the same
       * transaction. Absent for `next-queued`.
       */
      replacedDeployDetail?: string | null;
    }
  /** Every slot is held (automatic claims only). */
  | { claimed: null; reason: 'full' }
  /** Nothing is queued (`next-queued`), or the row is no longer pending (`request`). */
  | { claimed: null; reason: 'nothing-to-claim' };

/**
 * Claim a build slot and move the claimed request to `preview-building`, under a transaction-scoped
 * advisory lock so two claims can never both take the last slot.
 *
 * `next-queued` takes the oldest `preview-queued` request, and only while a slot is free.
 * `request` is a moderator's start (or rebuild): admitted even when every slot is held, so a
 * moderator's explicit start jumps the automatic queue. Its build still holds a slot, so automatic
 * starts wait for it.
 */
export async function claimReviewBuildSlot(
  target:
    | { kind: 'next-queued' }
    | { kind: 'request'; publishRequestId: string; actor: ReviewPreviewActor }
): Promise<ReviewBuildSlotClaim> {
  const { dbWrite } = await import('~/server/db/client');
  const now = new Date();
  return dbWrite.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${REVIEW_BUILD_SLOT_LOCK_TIMEOUT}'`);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${REVIEW_BUILD_SLOT_LOCK_CLASS}::int, 0::int)`;

    const select = {
      id: true,
      slug: true,
      bundleKey: true,
      forgejoCommitSha: true,
      deployDetail: true,
    } as const;
    if (target.kind === 'next-queued') {
      const held = await tx.appBlockPublishRequest.count({ where: buildSlotHolderWhere(now) });
      const next = await tx.appBlockPublishRequest.findFirst({
        where: { status: 'pending', deployState: 'preview-queued' },
        orderBy: { deployUpdatedAt: 'asc' },
        select,
      });
      if (!next) return { claimed: null, reason: 'nothing-to-claim' as const };
      if (held >= MAX_CONCURRENT_REVIEW_BUILDS) return { claimed: null, reason: 'full' as const };
      const { deployDetail: queuedDetail, ...queued } = next;
      const carry = claimCarry(queuedDetail, true);
      const { count } = await tx.appBlockPublishRequest.updateMany({
        where: { id: next.id, status: 'pending', deployState: 'preview-queued' },
        data: claimData(SYSTEM_REVIEW_ACTOR, now, carry),
      });
      if (count === 0) return { claimed: null, reason: 'nothing-to-claim' as const };
      return { claimed: { ...queued, carry } };
    }

    const row = await tx.appBlockPublishRequest.findFirst({
      where: { id: target.publishRequestId, status: 'pending' },
      select,
    });
    if (!row) return { claimed: null, reason: 'nothing-to-claim' as const };
    const { deployDetail, ...claimed } = row;
    const carry = claimCarry(deployDetail, false);
    await tx.appBlockPublishRequest.updateMany({
      where: { id: row.id, status: 'pending' },
      data: claimData(target.actor, now, carry),
    });
    return { claimed: { ...claimed, carry }, replacedDeployDetail: deployDetail };
  });
}

function claimData(actor: ReviewPreviewActor, now: Date, carry: ClaimCarry) {
  return {
    deployState: 'preview-building',
    // buildStartedAt from the claim on: a teardown before startClaimedReviewBuild's first write
    // must still leave the row holding its slot (STARTED_REVIEW_BUILD_DETAIL_MARK).
    deployDetail: JSON.stringify({
      ...reviewActorDetail(actor),
      buildStartedAt: now.toISOString(),
      ...carry,
    }),
    deployUpdatedAt: now,
  };
}

/** The audit fields a preview detail carries for its actor. */
export function reviewActorDetail(actor: ReviewPreviewActor): {
  actor: 'moderator' | 'system';
  modUserId?: number;
} {
  return actor.kind === 'moderator'
    ? { actor: 'moderator', modUserId: actor.userId }
    : { actor: 'system' };
}

/**
 * Start queued review builds while slots are free. Runs every minute (job) and whenever a build
 * settles or a preview is torn down. Never throws.
 */
export async function drainReviewPreviewQueue(): Promise<{ started: number; waiting: boolean }> {
  try {
    const { dbRead } = await import('~/server/db/client');
    const queued = await dbRead.appBlockPublishRequest.count({
      where: { status: 'pending', deployState: 'preview-queued' },
    });
    if (queued === 0) return { started: 0, waiting: false };
    const { isAppBlocksReviewAutodeployEnabled } = await import(
      '~/server/services/app-blocks-flag'
    );
    if (!(await isAppBlocksReviewAutodeployEnabled())) {
      // The flag is the kill switch for automatic builds, so nothing queued is built. Hand the
      // queued previews back to "waiting for a moderator" (no preview) rather than leave them
      // queued, where nothing would ever start them and they never expire.
      const { dbWrite } = await import('~/server/db/client');
      await dbWrite.appBlockPublishRequest.updateMany({
        where: { status: 'pending', deployState: 'preview-queued' },
        data: { deployState: null, deployDetail: null, deployUpdatedAt: new Date() },
      });
      await handBackAutomaticBuildsToModerators();
      return { started: 0, waiting: false };
    }

    const { startClaimedReviewBuild } = await import('./publish-request.service');
    let started = 0;
    // Bounded: each pass fills a slot or stops. One pass more than the cap, so a queue longer
    // than the free slots ends on `full` (counted as a wait) rather than on the bound.
    for (let i = 0; i <= MAX_CONCURRENT_REVIEW_BUILDS; i++) {
      const claim = await claimReviewBuildSlot({ kind: 'next-queued' });
      if (!claim.claimed) {
        if (claim.reason === 'full') {
          record('build_cap_wait');
          return { started, waiting: true };
        }
        break;
      }
      try {
        await startClaimedReviewBuild(claim.claimed, SYSTEM_REVIEW_ACTOR);
        record('queued_started');
        started++;
      } catch (err) {
        record('start_failed');
        warn('drainReviewPreviewQueue', `start failed (id=${claim.claimed.id})`, err);
      }
    }
    return { started, waiting: false };
  } catch (err) {
    warn('drainReviewPreviewQueue', 'drain failed', err);
    return { started: 0, waiting: false };
  }
}

/**
 * Automatic builds are switched off: nothing automatic will verify a request any more, so what
 * was waiting on them is shown to moderators (who can build it by hand) rather than left hidden.
 * A deferred build loses its deferral (`awaiting-build`); a pending retry becomes a failed preview
 * (`needs-attention`), keeping its recorded failure. Never throws.
 */
async function handBackAutomaticBuildsToModerators(): Promise<void> {
  try {
    const [{ dbWrite }, { REVIEW_BUILD_DEFERRED_DETAIL_MARK }] = await Promise.all([
      import('~/server/db/client'),
      import('~/shared/constants/app-review-build-gate'),
    ]);
    const now = new Date();
    await dbWrite.appBlockPublishRequest.updateMany({
      where: {
        status: 'pending',
        deployState: null,
        deployDetail: { contains: REVIEW_BUILD_DEFERRED_DETAIL_MARK },
      },
      data: { deployDetail: null, deployUpdatedAt: now },
    });
    await dbWrite.appBlockPublishRequest.updateMany({
      where: { status: 'pending', deployState: 'preview-retrying' },
      data: { deployState: 'preview-failed', deployUpdatedAt: now },
    });
  } catch (err) {
    warn('handBackAutomaticBuildsToModerators', 'failed', err);
  }
}

export type AutoStartOutcome =
  | 'disabled'
  | 'budget-refused'
  | 'budget-unavailable'
  | 'not-queued'
  | 'queued'
  | 'error';

/** How long an automatic build waits for an unreadable allowance counter before trying again. */
export const DEFERRED_BUILD_RETRY_MS = 5 * 60 * 1000;

/**
 * When a deferred automatic build may try for the allowance again: the next UTC midnight for a
 * spent daily allowance (the counters are per UTC day), a few minutes for an unreadable counter.
 */
export function deferredUntil(reason: 'daily-limit' | 'counter-unreadable', now: Date): Date {
  if (reason === 'counter-unreadable') return new Date(now.getTime() + DEFERRED_BUILD_RETRY_MS);
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
}

/**
 * Queue a new pending request's review preview for an automatic build. Inert unless the
 * `app-blocks-review-autodeploy` flag is on.
 *
 * 🔴 PAST THE SUBMITTER'S DAILY ALLOWANCE THE BUILD IS DEFERRED, NOT DROPPED. Under the build gate
 * (`~/shared/constants/app-review-build-gate`) a request is not reviewable until its build passes,
 * so "wait for a moderator" would leave it unverified and unseen. Instead the request records
 * `deferredUntil` (the next UTC day, when the allowance resets; a few minutes when the counter
 * could not be read) and stays `verifying`; the queue job (`resumeDeferredReviewBuilds`) tries
 * again then, charging the new day's allowance. The allowance still bounds how many automatic
 * builds an account gets per day. If automatic builds are switched off meanwhile, the deferral is
 * cleared and the request shows to moderators as not built yet.
 *
 * Never throws.
 */
export async function autoStartReviewPreview(args: {
  publishRequestId: string;
  submittedByUserId: number;
  slug: string;
}): Promise<AutoStartOutcome> {
  try {
    const { isAppBlocksReviewAutodeployEnabled } = await import(
      '~/server/services/app-blocks-flag'
    );
    if (!(await isAppBlocksReviewAutodeployEnabled())) return 'disabled';

    const bucket = await autoBuildBudgetBucket(args.submittedByUserId, args.slug);
    const budget = await takeAutoBuildBudget(bucket);
    if (budget !== 'ok') {
      record(budget === 'limited' ? 'budget_refused' : 'budget_unavailable');
      await deferAutoBuild(
        args.publishRequestId,
        budget === 'limited' ? 'daily-limit' : 'counter-unreadable'
      );
      return budget === 'limited' ? 'budget-refused' : 'budget-unavailable';
    }

    const { dbWrite } = await import('~/server/db/client');
    const now = new Date();
    const { count } = await dbWrite.appBlockPublishRequest.updateMany({
      // Only a request with no preview yet: a moderator may already have started one.
      where: { id: args.publishRequestId, status: 'pending', deployState: null },
      data: {
        deployState: 'preview-queued',
        deployDetail: JSON.stringify({
          ...reviewActorDetail(SYSTEM_REVIEW_ACTOR),
          queuedAt: now.toISOString(),
        }),
        deployUpdatedAt: now,
      },
    });
    if (count === 0) {
      // A moderator started it first (or it left pending): this submit used no automatic build.
      await refundAutoBuildBudget(bucket);
      return 'not-queued';
    }
    record('auto_started');
    await drainReviewPreviewQueue();
    return 'queued';
  } catch (err) {
    warn('autoStartReviewPreview', `failed (id=${args.publishRequestId})`, err);
    return 'error';
  }
}

/**
 * Record that a pending request's automatic build waits for the allowance (see
 * autoStartReviewPreview). Only a request with no preview: a moderator's start wins.
 */
async function deferAutoBuild(
  publishRequestId: string,
  reason: 'daily-limit' | 'counter-unreadable'
): Promise<void> {
  const { dbWrite } = await import('~/server/db/client');
  const now = new Date();
  await dbWrite.appBlockPublishRequest.updateMany({
    where: { id: publishRequestId, status: 'pending', deployState: null },
    data: {
      deployDetail: JSON.stringify({
        ...reviewActorDetail(SYSTEM_REVIEW_ACTOR),
        deferredUntil: deferredUntil(reason, now).toISOString(),
        deferReason: reason,
      }),
      deployUpdatedAt: now,
    },
  });
}

/** Rows one maintenance pass reads per kind: the job runs every minute, so a backlog drains. */
const MAINTENANCE_BATCH = 50;

/** Pages of deferred rows one pass reads looking for due ones (a bound on the job's work). */
const MAX_DEFERRED_PAGES = 20;

/**
 * Deferred automatic builds whose wait is over try for the allowance again (and are deferred
 * again, to the next day, if it is still spent). Called by the queue job. Never throws.
 */
export async function resumeDeferredReviewBuilds(now: Date = new Date()): Promise<number> {
  try {
    const [{ dbRead }, { REVIEW_BUILD_DEFERRED_DETAIL_MARK, parseGateDetail }] = await Promise.all([
      import('~/server/db/client'),
      import('~/shared/constants/app-review-build-gate'),
    ]);
    // Due-ness lives in the JSON detail, which the query cannot order on, so page past the rows
    // still waiting (a spent daily allowance waits for midnight) until a batch of DUE rows is
    // found: otherwise a short wait (an unreadable counter) queued behind them would starve.
    const where = {
      status: 'pending',
      deployState: null,
      deployDetail: { contains: REVIEW_BUILD_DEFERRED_DETAIL_MARK },
    };
    const due: Array<{ id: string; slug: string; submittedByUserId: number }> = [];
    for (let page = 0; page < MAX_DEFERRED_PAGES && due.length < MAINTENANCE_BATCH; page++) {
      const batch = await dbRead.appBlockPublishRequest.findMany({
        where,
        orderBy: [{ deployUpdatedAt: 'asc' }, { id: 'asc' }],
        skip: page * MAINTENANCE_BATCH,
        take: MAINTENANCE_BATCH,
        select: { id: true, slug: true, submittedByUserId: true, deployDetail: true },
      });
      for (const row of batch) {
        const until = parseGateDetail(row.deployDetail).deferredUntil;
        const at = typeof until === 'string' ? Date.parse(until) : NaN;
        if (Number.isFinite(at) && at > now.getTime()) continue;
        if (due.length < MAINTENANCE_BATCH) due.push(row);
      }
      if (batch.length < MAINTENANCE_BATCH) break;
    }
    let resumed = 0;
    for (const row of due) {
      const outcome = await autoStartReviewPreview({
        publishRequestId: row.id,
        submittedByUserId: row.submittedByUserId,
        slug: row.slug,
      });
      if (outcome === 'queued') resumed++;
    }
    return resumed;
  } catch (err) {
    warn('resumeDeferredReviewBuilds', 'failed', err);
    return 0;
  }
}

/**
 * The queue job's upkeep of the build gate, before it drains the queue: a review build whose
 * callback never came is failed (and retried), due automatic retries are queued, and deferred
 * automatic builds try for the allowance again. Never throws.
 */
export async function maintainReviewBuildGate(now: Date = new Date()): Promise<{
  stalled: number;
  retried: number;
  resumed: number;
}> {
  try {
    const { isAppBlocksReviewAutodeployEnabled } = await import(
      '~/server/services/app-blocks-flag'
    );
    if (!(await isAppBlocksReviewAutodeployEnabled())) {
      // A build whose callback never came must still leave `verifying`, flag or not (a
      // moderator's build goes straight to moderators; an automatic one is handed back below).
      const stalled = await failStalledReviewBuilds(now);
      await handBackAutomaticBuildsToModerators();
      return { stalled, retried: 0, resumed: 0 };
    }
  } catch (err) {
    warn('maintainReviewBuildGate', 'flag read failed', err);
    return { stalled: 0, retried: 0, resumed: 0 };
  }
  const stalled = await failStalledReviewBuilds(now);
  const retried = await queueDueReviewRetries(now);
  const resumed = await resumeDeferredReviewBuilds(now);
  return { stalled, retried, resumed };
}

/** Which daily counter a reading or refusal is about. */
export type AutoBuildBudgetCounterName = 'account' | 'fixture-slug' | 'fixture-total';
export type AutoBuildBudgetCounter = {
  key: RedisKeyTemplateSys;
  limit: number;
  name: AutoBuildBudgetCounterName;
};
export type AutoBuildBudgetBucket = {
  counters: AutoBuildBudgetCounter[];
  scope: 'account' | 'fixture-slug';
};

/**
 * Which counters an automatic build of `slug` by `userId` is charged to, and their limits. The one
 * definition the take, the refund and the read share. A build is admitted only while EVERY counter
 * is within its limit.
 *
 * A real account has one counter per UTC day for all its apps. A test-fixture account
 * (`APP_REVIEW_AUTO_BUILD_FIXTURE_USER_IDS`) has one per app slug per UTC day, so the many test
 * runs sharing it each get their own allowance and one run cannot spend another's, plus one daily
 * total across its slugs, so the fixture's builds stay bounded however many runs there are. Both
 * live in a separate key space: a fixture never counts against a real account.
 */
export async function autoBuildBudgetBucket(
  userId: number,
  slug: string
): Promise<AutoBuildBudgetBucket> {
  const [{ REDIS_SYS_KEYS }, { env }] = await Promise.all([
    import('~/server/redis/client'),
    import('~/env/server'),
  ]);
  const day = new Date().toISOString().slice(0, 10);
  const base = REDIS_SYS_KEYS.BLOCKS.REVIEW_AUTO_BUILDS;
  if (env.APP_REVIEW_AUTO_BUILD_FIXTURE_USER_IDS.includes(userId)) {
    return {
      counters: [
        {
          key: `${base}:fixture:${userId}:${slug}:${day}` as const,
          limit: AUTO_REVIEW_BUILDS_PER_FIXTURE_SLUG_PER_DAY,
          name: 'fixture-slug',
        },
        {
          key: `${base}:fixture:${userId}:${day}` as const,
          limit: AUTO_REVIEW_BUILDS_PER_FIXTURE_PER_DAY,
          name: 'fixture-total',
        },
      ],
      scope: 'fixture-slug',
    };
  }
  return {
    counters: [
      {
        key: `${base}:${userId}:${day}` as const,
        limit: AUTO_REVIEW_BUILDS_PER_USER_PER_DAY,
        name: 'account',
      },
    ],
    scope: 'account',
  };
}

/**
 * Count one automatic build against every counter of its bucket. A refused build is given back on
 * every counter, so a run past one limit (its slug) does not keep draining another (the fixture's
 * total) that other runs share. Fails CLOSED: an unreadable counter is `unavailable`, which the
 * caller treats like a spent budget.
 */
async function takeAutoBuildBudget(
  bucket: AutoBuildBudgetBucket
): Promise<'ok' | 'limited' | 'unavailable'> {
  const { sysRedis, withSysReadDeadline } = await import('~/server/redis/client');
  try {
    const tx = sysRedis.multi();
    for (const { key } of bucket.counters) {
      tx.set(key, '0', { NX: true, EX: AUTO_BUILD_BUDGET_TTL_SECONDS });
      tx.incr(key);
    }
    const res = await withSysReadDeadline(tx.exec());
    // Replies come in (SET, INCR) pairs, one pair per counter.
    const used = bucket.counters.map((_, i) => Number(res?.[i * 2 + 1]));
    if (!used.every(Number.isFinite)) return 'unavailable';
    if (used.every((n, i) => n <= bucket.counters[i].limit)) return 'ok';
    await refundAutoBuildBudget(bucket);
    return 'limited';
  } catch {
    return 'unavailable';
  }
}

/** Give back a build counted by {@link takeAutoBuildBudget}. Best-effort. */
async function refundAutoBuildBudget(bucket: AutoBuildBudgetBucket): Promise<void> {
  try {
    const { sysRedis, withSysReadDeadline } = await import('~/server/redis/client');
    for (const { key } of bucket.counters) await withSysReadDeadline(sysRedis.decr(key));
  } catch {
    // The counter expires with the day; a lost refund costs one build of budget.
  }
}

export type AutoBuildBudgetReading =
  | {
      available: true;
      scope: AutoBuildBudgetBucket['scope'];
      /** The counter with the least left, which is the one that refuses the next build. */
      counter: AutoBuildBudgetCounterName;
      limit: number;
      remaining: number;
    }
  | { available: false; scope: AutoBuildBudgetBucket['scope'] };

/**
 * How many automatic review builds `userId` has left today for `slug`, without spending one: the
 * smallest remainder over the bucket's counters, with that counter's name and `limit`. `remaining` 0 means
 * the next submission's preview waits for a moderator. `available: false` when a counter cannot be
 * read, which the take would treat as spent.
 */
export async function readAutoBuildBudget(
  userId: number,
  slug: string
): Promise<AutoBuildBudgetReading> {
  const { counters, scope } = await autoBuildBudgetBucket(userId, slug);
  try {
    const { sysRedis, withSysReadDeadline } = await import('~/server/redis/client');
    let tightest: { counter: AutoBuildBudgetCounterName; limit: number; remaining: number } | null =
      null;
    for (const { key, limit, name } of counters) {
      const raw = await withSysReadDeadline(sysRedis.get(key));
      const used = raw == null ? 0 : Number(raw);
      if (!Number.isFinite(used)) return { available: false, scope };
      const remaining = Math.max(0, limit - used);
      if (!tightest || remaining < tightest.remaining) {
        tightest = { counter: name, limit, remaining };
      }
    }
    if (!tightest) return { available: false, scope };
    return { available: true, scope, ...tightest };
  } catch {
    return { available: false, scope };
  }
}

/** New-submission alerts per submitter per UTC hour, before they are rolled up. */
export const SUBMISSION_ALERTS_PER_USER_PER_HOUR = 10;

const clusterCounters = () => import('~/server/utils/cluster-window-count');

/** A UTC-day window's TTL: a day plus slack, so a key outlives the day it counts. */
const AGENT_DAY_KEY_TTL_S = 26 * 60 * 60;

/**
 * Whether this submitter's next alert is posted: `alert` up to the hourly limit, `rollup` exactly
 * once when it is passed (one "more submissions" notice), `silent` after that. Fails to SILENT:
 * when the counter cannot be read no alert is posted, so an outage can never flood the channel.
 */
async function takeSubmissionAlertSlot(userId: number): Promise<'alert' | 'rollup' | 'silent'> {
  try {
    const { REDIS_KEYS } = await import('~/server/redis/client');
    const hour = new Date().toISOString().slice(0, 13);
    const key = `${REDIS_KEYS.BLOCKS.REVIEW_SUBMISSION_ALERTS}:${userId}:${hour}` as const;
    const { takeClusterWindowCount } = await clusterCounters();
    const n = await takeClusterWindowCount('takeSubmissionAlertSlot', key, 2 * 60 * 60);
    if (!Number.isFinite(n)) return 'silent';
    if (n <= SUBMISSION_ALERTS_PER_USER_PER_HOUR) return 'alert';
    return n === SUBMISSION_ALERTS_PER_USER_PER_HOUR + 1 ? 'rollup' : 'silent';
  } catch {
    return 'silent';
  }
}

export type NewPendingSubmission = {
  publishRequestId: string;
  slug: string;
  version: string;
  appName: string;
  submittedByUserId: number;
  origin: 'upload' | 'push';
};

/**
 * Everything that follows a NEW pending publish request: its automatic review build, behind
 * `app-blocks-review-autodeploy` (off: nothing is queued). Called fire-and-forget after the row
 * commits, once per new request (not on a refresh of an existing one). Never throws.
 *
 * 🔴 NO MODERATOR ALERT HERE. Under the build gate a new request is not reviewable until its
 * build passes, so the alert is posted when it becomes reviewable
 * ({@link notifyModsOfReviewableRequest}: on the first passed build, or when the build could not
 * be checked) — never for a request moderators cannot see.
 */
export async function onNewPendingSubmission(sub: NewPendingSubmission): Promise<void> {
  try {
    const { isAppBlocksReviewAutodeployEnabled } = await import(
      '~/server/services/app-blocks-flag'
    );
    if (!(await isAppBlocksReviewAutodeployEnabled())) return;
  } catch (err) {
    warn('onNewPendingSubmission', `flag read failed (id=${sub.publishRequestId})`, err);
    return;
  }
  await autoStartReviewPreview({
    publishRequestId: sub.publishRequestId,
    submittedByUserId: sub.submittedByUserId,
    slug: sub.slug,
  });
}

/** Why a request just became visible to moderators. */
export type ReviewableReason = 'build-passed' | 'build-not-checked';

/**
 * A pending request just became reviewable: its first review build passed, or its build could not
 * be checked for a reason that is not the author's. Post it to the moderator alerts channel (the
 * alert that used to fire at submit). Behind `app-blocks-review-autodeploy`, as that alert was.
 * Never throws.
 */
export async function notifyModsOfReviewableRequest(
  publishRequestId: string,
  reason: ReviewableReason
): Promise<'delivered' | 'rejected' | 'unconfigured' | 'throttled' | 'skipped' | 'error'> {
  try {
    const [{ isAppBlocksReviewAutodeployEnabled }, { dbRead }] = await Promise.all([
      import('~/server/services/app-blocks-flag'),
      import('~/server/db/client'),
    ]);
    if (!(await isAppBlocksReviewAutodeployEnabled())) return 'skipped';
    const row = await dbRead.appBlockPublishRequest.findUnique({
      where: { id: publishRequestId },
      select: {
        id: true,
        status: true,
        slug: true,
        version: true,
        manifest: true,
        bundleKey: true,
        submittedByUserId: true,
      },
    });
    if (!row || row.status !== 'pending') return 'skipped';
    const name = (row.manifest as { name?: unknown } | null)?.name;
    return await notifyModsOfNewSubmission(
      {
        publishRequestId: row.id,
        slug: row.slug,
        version: row.version,
        appName: typeof name === 'string' && name ? name : row.slug,
        submittedByUserId: row.submittedByUserId,
        origin: row.bundleKey ? 'upload' : 'push',
      },
      reason
    );
  } catch (err) {
    warn('notifyModsOfReviewableRequest', `failed (id=${publishRequestId})`, err);
    return 'error';
  }
}

/**
 * Post a reviewable submission to the moderator alerts channel, at most
 * {@link SUBMISSION_ALERTS_PER_USER_PER_HOUR} per submitter per hour, then one roll-up notice.
 * Never throws.
 */
export async function notifyModsOfNewSubmission(
  sub: NewPendingSubmission,
  reason: ReviewableReason = 'build-passed'
): Promise<'delivered' | 'rejected' | 'unconfigured' | 'throttled' | 'error'> {
  try {
    const slot = await takeSubmissionAlertSlot(sub.submittedByUserId);
    if (slot === 'silent') return 'throttled';
    const [{ dbRead }, { getBaseUrl }, { notifyModAlert }] = await Promise.all([
      import('~/server/db/client'),
      import('~/server/utils/url-helpers'),
      import('~/server/common/mod-alert'),
    ]);
    const user = await dbRead.user
      .findUnique({ where: { id: sub.submittedByUserId }, select: { username: true } })
      .catch(() => null);
    const author = discordText(user?.username ?? `user ${sub.submittedByUserId}`, 60);
    if (slot === 'rollup') {
      return await notifyModAlert(
        `More app submissions from ${author}`,
        [
          `${author} has submitted more than ${SUBMISSION_ALERTS_PER_USER_PER_HOUR} apps this hour; further submissions this hour are not alerted.`,
          `Queue: ${getBaseUrl()}/apps/review`,
        ].join('\n'),
        { noMentions: true }
      );
    }
    const name = discordText(sub.appName, 100);
    const description = [
      `**${name}** ${discordText(sub.slug, 40)} v${discordText(sub.version, 32)}`,
      `Author: ${author}`,
      `Submitted by ${sub.origin === 'push' ? 'git push' : 'bundle upload'}`,
      reason === 'build-passed'
        ? 'Build check: passed'
        : 'Build check: could not be checked (platform build trouble); rebuild the preview to review it',
      `Review: ${getBaseUrl()}/apps/review/${sub.publishRequestId}`,
    ].join('\n');
    const title =
      reason === 'build-passed'
        ? `New app submission: ${name}`
        : `App submission needs a rebuild: ${name}`;
    return await notifyModAlert(title, description, { noMentions: true });
  } catch (err) {
    warn('notifyModsOfNewSubmission', `failed (id=${sub.publishRequestId})`, err);
    return 'error';
  }
}

/**
 * Author-controlled text in a Discord embed: one line, bounded, with every markdown character
 * escaped (so `[label](url)` cannot render as a masked link) and `@` broken so it cannot read as a
 * mention. The webhook payload also disables mentions outright (`noMentions`).
 */
export function discordText(value: string, max: number): string {
  return value
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, max)
    .replace(/[\\`*_~|>[\]()<#:-]/g, (c) => `\\${c}`)
    .replace(/@/g, '@\u200b');
}

/**
 * A review build left the building/deploying states (live, or failed). Frees its slot to the
 * queue and may start the agent review — whether or not the preview came up: the agent reads
 * the submitted bundle, not the preview, and every submission gets a review (a failed preview
 * still keeps the submission out of the moderator fast lane). Never throws.
 */
export async function onReviewBuildSettled(args: {
  publishRequestId: string;
  live: boolean;
  /**
   * `false` when the request will not reach moderators from this build (the app's own build
   * failed, or an automatic retry is coming): no agent review is spent on it yet.
   */
  startAgentReview?: boolean;
}): Promise<void> {
  try {
    await drainReviewPreviewQueue();
    if (args.startAgentReview === false) return;
    await maybeAutoStartAgentReview(args.publishRequestId);
  } catch (err) {
    warn('onReviewBuildSettled', `failed (id=${args.publishRequestId})`, err);
  }
}

export type AgentReviewAutostartOutcome =
  | 'disabled'
  | 'already-reviewed'
  | 'budget-refused'
  | 'started'
  | 'error';

/**
 * The agent review spend counted against today's platform budget (UTC day): the recorded cost of
 * every agent review started today, plus the per-review cap for each one started today with NO
 * cost reported, whatever its status. A torn-down, failed or swept run ends without the callback
 * ever recording its cost (the callback only writes `running` rows), so its real spend is unknown
 * and is counted at the most it could have been.
 */
export async function agentReviewSpendTodayUsd(now: Date = new Date()): Promise<number> {
  const [{ dbWrite }, { env }] = await Promise.all([
    import('~/server/db/client'),
    import('~/env/server'),
  ]);
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const [costed, uncosted] = await Promise.all([
    dbWrite.appReviewAgentReport.aggregate({
      where: { startedAt: { gte: dayStart }, costUsd: { not: null } },
      _sum: { costUsd: true },
    }),
    dbWrite.appReviewAgentReport.count({
      where: { startedAt: { gte: dayStart }, costUsd: null },
    }),
  ]);
  return (
    Number(costed._sum.costUsd ?? 0) +
    uncosted * perReviewCapUsd(env) +
    (await readListingCheckSpendUsd(now))
  );
}

async function listingCheckSpendKey(now: Date) {
  const { REDIS_SYS_KEYS } = await import('~/server/redis/client');
  return `${REDIS_SYS_KEYS.BLOCKS.LISTING_CHECK_SPEND}:${now.toISOString().slice(0, 10)}` as const;
}

/**
 * Today's model spend of the impersonation check on approved apps' listing edits, which has no
 * report row of its own to be counted from. Unreadable counts as nothing: the amounts are
 * fractions of a cent per check, and the reservation read below already refuses a start when
 * Redis cannot be read.
 */
async function readListingCheckSpendUsd(now: Date): Promise<number> {
  try {
    const { sysRedis, withSysReadDeadline } = await import('~/server/redis/client');
    const raw = await withSysReadDeadline(sysRedis.get(await listingCheckSpendKey(now)));
    const cents = Number(raw);
    return Number.isFinite(cents) && cents > 0 ? cents / 100 : 0;
  } catch {
    return 0;
  }
}

/** Add one listing-edit impersonation check's model spend to today's total. Best-effort. */
export async function recordListingCheckSpendUsd(usd: number): Promise<void> {
  if (!Number.isFinite(usd) || usd <= 0) return;
  try {
    const { sysRedis, withSysReadDeadline } = await import('~/server/redis/client');
    const key = await listingCheckSpendKey(new Date());
    await withSysReadDeadline(
      sysRedis
        .multi()
        .set(key, '0', { NX: true, EX: 26 * 60 * 60 })
        .incrBy(key, Math.max(1, Math.round(usd * 100)))
        .exec()
    );
  } catch {
    // Lost spend only makes the day's total read low by a fraction of a cent.
  }
}

function perReviewCapUsd(env: { AGENT_REVIEW_COST_CAP_USD: string }): number {
  const cap = Number(env.AGENT_REVIEW_COST_CAP_USD);
  return Number.isFinite(cap) && cap > 0 ? cap : 0;
}

/**
 * Start the agent review for a request whose review build just settled (live or failed), when the
 * `app-blocks-agentic-review-autostart` flag is on and the `app-blocks-agentic-review` flag's base
 * value is on, no agent review has run for the request yet,
 * and one more review at its per-review cap fits in today's platform budget. Past the budget it is
 * refused; a moderator can still start one by hand. Never throws.
 */
export type AgentAutostartDeps = {
  /** The shared switch pair, `isAgentReviewAutomationEnabled`. */
  automationOn: () => Promise<boolean>;
  startAgentReview: (args: { publishRequestId: string; modUserId: null }) => Promise<unknown>;
};

export async function maybeAutoStartAgentReview(
  publishRequestId: string,
  /** Injectable for the concurrency test; defaults to the flags and agent-review service. */
  deps: Partial<AgentAutostartDeps> = {}
): Promise<AgentReviewAutostartOutcome> {
  try {
    const d: AgentAutostartDeps = {
      automationOn: async () =>
        (await import('~/server/services/app-blocks-flag')).isAgentReviewAutomationEnabled(),
      startAgentReview: async (args) =>
        (await import('./agent-review.service')).startAgentReview(args),
      ...deps,
    };
    if (!(await d.automationOn())) return 'disabled';

    const [{ dbRead }, { env }] = await Promise.all([
      import('~/server/db/client'),
      import('~/env/server'),
    ]);
    const existing = await dbRead.appReviewAgentReport.findFirst({
      where: { publishRequestId },
      select: { id: true },
    });
    if (existing) return 'already-reviewed';

    // Reserve this start's cap BEFORE reading today's spend, so concurrent go-lives cannot each
    // see room for one more and all start: every start in flight is counted (its reservation)
    // until its report row exists, after which the spend read counts it instead.
    const capCents = Math.round(perReviewCapUsd(env) * 100);
    const reservation = await reserveAgentAutostartBudget(capCents);
    if (reservation === null) {
      // The reservation cannot be read: refuse rather than start uncounted.
      record('agent_review_budget_refused');
      return 'budget-refused';
    }
    try {
      const spent = await agentReviewSpendTodayUsd();
      if (spent + reservation.totalCents / 100 > env.AGENT_REVIEW_AUTOSTART_DAILY_BUDGET_USD) {
        record('agent_review_budget_refused');
        return 'budget-refused';
      }
      await d.startAgentReview({ publishRequestId, modUserId: null });
      record('agent_review_auto_started');
      return 'started';
    } finally {
      // Released on the key it was taken on, even when the UTC day turned in between.
      await releaseAgentAutostartBudget(capCents, reservation.key);
    }
  } catch (err) {
    record('agent_review_start_failed');
    warn('maybeAutoStartAgentReview', `failed (id=${publishRequestId})`, err);
    return 'error';
  }
}

type AgentAutostartReservedKey = Awaited<ReturnType<typeof agentAutostartReservedKey>>;

async function agentAutostartReservedKey() {
  const { REDIS_KEYS } = await import('~/server/redis/client');
  const day = new Date().toISOString().slice(0, 10);
  return `${REDIS_KEYS.BLOCKS.AGENT_REVIEW_AUTOSTART_RESERVED}:${day}` as const;
}

/**
 * Add `cents` to today's in-flight reservation. Returns the new total and the key it was taken on
 * (the release must use the same one), or null when unreadable.
 */
async function reserveAgentAutostartBudget(
  cents: number
): Promise<{ totalCents: number; key: AgentAutostartReservedKey } | null> {
  try {
    const key = await agentAutostartReservedKey();
    const { takeClusterWindowCount } = await clusterCounters();
    const total = await takeClusterWindowCount(
      'reserveAgentAutostartBudget',
      key,
      AGENT_DAY_KEY_TTL_S,
      { by: cents }
    );
    return Number.isFinite(total) ? { totalCents: total, key } : null;
  } catch {
    return null;
  }
}

/** Release a reservation taken by {@link reserveAgentAutostartBudget}. Best-effort. */
async function releaseAgentAutostartBudget(
  cents: number,
  key: AgentAutostartReservedKey
): Promise<void> {
  try {
    const { takeClusterWindowCount } = await clusterCounters();
    await takeClusterWindowCount('releaseAgentAutostartBudget', key, AGENT_DAY_KEY_TTL_S, {
      by: -cents,
    });
  } catch {
    // The key expires with the day; a lost release only makes later starts more conservative.
  }
}

function warn(fn: string, what: string, err: unknown): void {
  // eslint-disable-next-line no-console
  console.warn(`[${fn}] ${what}: ${err instanceof Error ? err.message : String(err)}`);
}

/**
 * THE BUILD GATE'S WRITES (kept in this module: it is already in the import cycle with
 * publish-request.service, so these add no module to it) for a failed review build (`~/shared/constants/app-review-build-gate`):
 * classify the failure once (`review-build-failure`), then put the request where that leaves it.
 *
 * | outcome           | stored state           | author             | moderators           |
 * |-------------------|------------------------|--------------------|----------------------|
 * | the app's fault   | `preview-build-failed` | sees the error     | not in the queue     |
 * | retry             | `preview-retrying`     | "checking build"   | not in the queue     |
 * | not checked       | `preview-failed`       | "checking build"   | in the queue (*)     |
 *
 * (*) Alerted, unless the request was already verified (it was in the queue and alerted then) or
 * the build was a moderator's own (that moderator is looking at it).
 *
 * A request whose build already passed (`verifiedSha`) stays verified whatever a later rebuild
 * does: the gate reads the passed build first. The one exception is an ENFORCED boot-check
 * failure (source `boot-check`): the build passed but the app never loads, so its caller
 * (`review-build-callback`) removes the verification from `baseDetail` before this write.
 */

/** What every failed-build write needs. */
export type SettleFailedReviewBuildArgs = {
  publishRequestId: string;
  /** The detail the failed build was running under (its sha, host, actor, attempt, verification). */
  baseDetail: ReviewPreviewDetail;
  source: ReviewBuildFailureSource;
  /** The write's guard (see markReviewPreviewState). */
  guard: {
    requireActivePreview?: boolean;
    expectedSha?: string;
    expectedState?: StoredReviewPreviewState;
  };
  now?: Date;
};

export type SettledFailedReviewBuild = {
  state: 'preview-build-failed' | 'preview-retrying' | 'preview-failed';
  classification: ReviewBuildFailureClassification;
  /** Rows written: 0 when the guard matched nothing, -1 when the write failed. */
  marked: number;
};

/** The moderator-facing one-line summary of a failed review build. */
export function reviewBuildFailureSummary(args: {
  classification: ReviewBuildFailureClassification;
  failedStep?: string;
  state: SettledFailedReviewBuild['state'];
  attempt: number;
}): string {
  const where = isBuildPipelineStep(args.failedStep)
    ? ` at ${BUILD_STEP_LABELS[args.failedStep]}`
    : args.classification.rule === 'stalled'
    ? ' (no result: the build stalled)'
    : args.classification.rule === 'start'
    ? ' to start'
    : args.classification.rule === 'boot-check'
    ? ' at the boot check (the app never finished loading)'
    : '';
  switch (args.state) {
    case 'preview-build-failed':
      return `Review build failed${where}: a problem in the app. The developer is shown the error.`;
    case 'preview-retrying':
      return `Review build failed${where} (not the app's fault); retrying automatically (attempt ${args.attempt} of ${REVIEW_BUILD_MAX_ATTEMPTS}).`;
    case 'preview-failed':
      return `Review build failed${where} and could not be checked (${args.classification.cause} cause, attempt ${args.attempt}). Rebuild the preview.`;
  }
}

/**
 * Record a failed review build: classify it, then write `preview-build-failed`, `preview-retrying`
 * or `preview-failed` under `guard`. Alerts moderators when the request becomes visible to them.
 * Never throws (each write is best-effort, like markReviewPreviewState).
 */
export async function settleFailedReviewBuild(
  args: SettleFailedReviewBuildArgs
): Promise<SettledFailedReviewBuild> {
  const now = args.now ?? new Date();
  const classification = classifyReviewBuildFailure(args.source);
  const attempt =
    Number.isInteger(args.baseDetail.attempt) && (args.baseDetail.attempt as number) >= 1
      ? (args.baseDetail.attempt as number)
      : 1;
  const outcome = reviewBuildFailureOutcome({
    classification,
    attempt,
    automatic: args.baseDetail.actor !== 'moderator',
    now,
  });
  const failedStep = args.source.kind === 'callback' ? args.source.failedStep : undefined;
  const excerpt =
    args.source.kind === 'callback' || args.source.kind === 'boot-check'
      ? args.source.excerpt
      : undefined;
  const buildFailure: ReviewBuildFailureRecord = {
    cause: classification.cause,
    rule: classification.rule,
    ...(failedStep && failedStep !== 'none' ? { failedStep } : {}),
    ...(excerpt ? { excerpt } : {}),
    attempt,
    at: now.toISOString(),
  };
  const state: SettledFailedReviewBuild['state'] =
    outcome.next === 'build-failed'
      ? 'preview-build-failed'
      : outcome.next === 'retry'
      ? 'preview-retrying'
      : 'preview-failed';
  // An earlier `error` (a start or trigger message) is kept only when this write has nothing
  // better: the summary names the step and the outcome.
  const summary = reviewBuildFailureSummary({
    classification,
    failedStep,
    state,
    attempt: outcome.next === 'retry' ? outcome.attempt : attempt,
  });
  const detail: ReviewPreviewDetail = {
    ...args.baseDetail,
    buildFailure,
    error:
      args.source.kind === 'start' && args.baseDetail.error
        ? `${summary} ${args.baseDetail.error}`.slice(0, 480)
        : summary,
    ...(outcome.next === 'retry'
      ? { attempt: outcome.attempt, retryAt: outcome.retryAt.toISOString() }
      : { retryAt: undefined }),
  };
  const { markReviewPreviewState } = await import('./publish-request.service');
  const marked = await markReviewPreviewState(args.publishRequestId, state, detail, args.guard);

  // The request reaches moderators only now, and only if its build had not passed before (a
  // verified request was already in their queue and alerted) and the build was not a moderator's
  // own (that moderator is looking at it already).
  if (
    marked > 0 &&
    state === 'preview-failed' &&
    !args.baseDetail.verifiedSha &&
    args.baseDetail.actor !== 'moderator'
  ) {
    void notifyModsOfReviewableRequest(args.publishRequestId, 'build-not-checked');
  }
  return { state, classification, marked };
}

/**
 * A review build still `preview-building` past the build-slot window never reported back (its
 * callback was lost, the run was deleted). Fail it as a platform failure, so it is retried or
 * shown to moderators rather than waiting unverified forever. The write requires the row to still
 * be `preview-building` with the same detail, so a callback landing meanwhile wins. Never throws.
 */
export async function failStalledReviewBuilds(now: Date = new Date()): Promise<number> {
  try {
    const [{ dbRead }, { parseReviewDetail }] = await Promise.all([
      import('~/server/db/client'),
      import('./publish-request.service'),
    ]);
    const rows = await dbRead.appBlockPublishRequest.findMany({
      where: {
        status: 'pending',
        deployState: 'preview-building',
        deployUpdatedAt: { lt: new Date(now.getTime() - REVIEW_BUILD_SLOT_STALE_MS) },
      },
      orderBy: { deployUpdatedAt: 'asc' },
      take: MAINTENANCE_BATCH,
      select: { id: true, deployDetail: true },
    });
    let failed = 0;
    for (const row of rows) {
      const baseDetail = parseReviewDetail(row.deployDetail);
      const settled = await settleFailedReviewBuild({
        publishRequestId: row.id,
        baseDetail,
        source: { kind: 'stalled' },
        guard: {
          expectedState: 'preview-building',
          ...(baseDetail.sha ? { expectedSha: baseDetail.sha } : {}),
        },
        now,
      });
      if (settled.marked > 0) failed++;
    }
    return failed;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      `[failStalledReviewBuilds] failed: ${err instanceof Error ? err.message : String(err)}`
    );
    return 0;
  }
}

/**
 * Due automatic retries (`preview-retrying` past `retryAt`) go back on the build queue, keeping
 * their attempt number; the queue drain starts them under the platform-wide build cap. A retry
 * charges nothing to the author's daily allowance: the failure was not theirs. Never throws.
 */
export async function queueDueReviewRetries(now: Date = new Date()): Promise<number> {
  try {
    const [{ dbRead, dbWrite }, { parseReviewDetail }] = await Promise.all([
      import('~/server/db/client'),
      import('./publish-request.service'),
    ]);
    const rows = await dbRead.appBlockPublishRequest.findMany({
      where: { status: 'pending', deployState: 'preview-retrying' },
      orderBy: { deployUpdatedAt: 'asc' },
      take: MAINTENANCE_BATCH,
      select: { id: true, deployDetail: true, deployUpdatedAt: true },
    });
    let queued = 0;
    for (const row of rows) {
      const detail = parseReviewDetail(row.deployDetail);
      const due = detail.retryAt ? Date.parse(detail.retryAt) : NaN;
      if (Number.isFinite(due) && due > now.getTime()) continue;
      const { count } = await dbWrite.appBlockPublishRequest.updateMany({
        // The row as read: a moderator's rebuild or teardown meanwhile wins.
        where: {
          id: row.id,
          status: 'pending',
          deployState: 'preview-retrying',
          deployUpdatedAt: row.deployUpdatedAt,
        },
        data: {
          deployState: 'preview-queued',
          deployDetail: JSON.stringify({
            actor: 'system',
            queuedAt: now.toISOString(),
            attempt: detail.attempt,
            // A passed build stays passed (the build gate), though none reaches a retry today.
            ...(detail.verifiedSha ? { verifiedSha: detail.verifiedSha } : {}),
            ...(detail.verifiedAt ? { verifiedAt: detail.verifiedAt } : {}),
            ...carriedBuildDigests(detail as Record<string, unknown>),
            // The failure that caused the retry stays readable while it waits.
            ...(detail.buildFailure ? { buildFailure: detail.buildFailure } : {}),
          }),
          deployUpdatedAt: now,
        },
      });
      queued += count;
    }
    return queued;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      `[queueDueReviewRetries] failed: ${err instanceof Error ? err.message : String(err)}`
    );
    return 0;
  }
}
