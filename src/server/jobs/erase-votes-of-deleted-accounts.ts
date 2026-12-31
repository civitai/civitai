import * as z from 'zod';
import { dbWrite } from '~/server/db/client';
import { dbKV } from '~/server/db/db-helpers';
import { logToAxiom } from '~/server/logging/client';
import {
  eraseFeaturePageVotes,
  isFeaturePagesSignerConfigured,
  type FeaturePageVoteErasure,
} from '~/server/services/feature-pages.service';
import type { JobContext } from './job';
import { createJob, getJobDate } from './job';

/**
 * Erases the Feature Page votes of deleted accounts on the data.civitai.com platform. `deleteUser`
 * asks once, best effort; this job asks again, hourly, and finishes what that call missed.
 *
 * With `?since=<ISO date with a zone>` it asks for every account deleted since then, with its own
 * state: after the platform's data was restored from a backup, erased votes are back in it. Such a
 * run never throws for unfinished work, it answers `done: false`; call it until `done: true`. An
 * answer without `done` started nothing. `restart=1` drops the place an earlier `since` run left.
 *
 * An answer of 0 removed is no proof that the platform could find the votes: see its contract
 * (portable-data-engine, docs/contracts/platform-wire.md, 2.1).
 */

const JOB_NAME = 'erase-votes-of-deleted-accounts';
export const VOTE_ERASE_STATE_KEY = JOB_NAME;
export const VOTE_ERASE_SINCE_STATE_KEY = `${JOB_NAME}-since`;
export const VOTE_ERASE_HEARTBEAT_KEY = `${JOB_NAME}-heartbeat`;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** The day the first feature page went public; no older account can have a vote. */
const FIRST_PAGE_LIVE = '2026-12-16T00:00:00.000Z';
/**
 * Each account is asked again for this long after its deletion: a vote can still land after it.
 */
const OVERLAP_MS = 6 * HOUR_MS;
/** Under the job lock's 5 minutes. */
const RUN_BUDGET_MS = 4 * 60 * 1000;
const PAGE = 200;
/** More unfinished accounts than this are not about single accounts: no new ones are asked. */
const MAX_RETRIES = 500;
/** Accounts in a row the platform could not serve at all before the run gives up. */
const MAX_UNAVAILABLE = 3;
const OWED_ATTEMPTS = 3;
const OWED_PAUSE_MS = 1000;
/** Votes must be gone within a month of the deletion. Halfway there, someone should look. */
const LATE_AFTER_MS = 14 * DAY_MS;
const STALLED_AFTER_MS = 26 * HOUR_MS;

/** A position in the list of deleted accounts; `deletedAt` is an ISO string in UTC. */
type Place = { deletedAt: string; id: number };

/** One stored value, so a crash can repeat work but never drop an account. */
type State = {
  place: Place;
  /** The last run stopped early, so the next one goes on from `place` without the overlap. */
  behind: boolean;
  /** Accounts that were passed over unfinished. */
  retry: number[];
  /**
   * The last account answered `owed`. One is enough: the platform's next successful call, for any
   * account, finishes everything owed.
   */
  owed: number | null;
};

type Counts = {
  checked: number;
  restored: number;
  removed: number;
  records: number;
};

export type VoteEraseResult = Counts & {
  unfinished: number;
  stopped: 'unavailable' | 'retry-list-full' | 'time' | 'canceled' | null;
  done: boolean;
};

type RunOptions = {
  erase?: (userId: number) => Promise<FeaturePageVoteErasure>;
  jobContext?: Pick<JobContext, 'status'>;
  clock?: () => number;
  pause?: (ms: number) => Promise<unknown>;
  maxRetries?: number;
};

const isBefore = (a: Place, b: Place) =>
  a.deletedAt < b.deletedAt || (a.deletedAt === b.deletedAt && a.id < b.id);

// ISO strings on both sides: Postgres drops the zone of a text it casts to `timestamp`, so only a
// UTC one keeps its meaning.
async function deletedAccountsAfter(after: Place): Promise<Place[]> {
  return dbWrite.$queryRaw<Place[]>`
    SELECT u.id, to_char(u."deletedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "deletedAt"
    FROM "User" u
    WHERE u."deletedAt" >= ${after.deletedAt}::timestamp(3)
      AND (u."deletedAt" > ${after.deletedAt}::timestamp(3) OR u.id > ${after.id})
    ORDER BY u."deletedAt", u.id
    LIMIT ${PAGE}
  `;
}

/** When the account was deleted, or null when it is live again. From the primary. */
async function deletedAtNow(userId: number): Promise<string | null> {
  const [row] = await dbWrite.$queryRaw<{ deletedAt: string | null }[]>`
    SELECT to_char(u."deletedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "deletedAt"
    FROM "User" u WHERE u.id = ${userId}
  `;
  return row?.deletedAt ?? null;
}

/** Works from `state` until it has caught up or must stop, and returns the state to store. */
async function runFrom(
  state: State,
  {
    erase = eraseFeaturePageVotes,
    jobContext,
    clock = Date.now,
    pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    maxRetries = MAX_RETRIES,
  }: RunOptions
): Promise<{ state: State; result: VoteEraseResult }> {
  const deadline = clock() + RUN_BUDGET_MS;
  const counts: Counts = { checked: 0, restored: 0, removed: 0, records: 0 };
  const retry = new Set(state.retry);
  let owed = state.owed;
  let unavailableInARow = 0;
  let stopped: VoteEraseResult['stopped'] = null;
  let caughtUp = false;

  const from: Place = state.behind
    ? state.place
    : {
        deletedAt: new Date(Date.parse(state.place.deletedAt) - OVERLAP_MS).toISOString(),
        id: 0,
      };
  let at = from;

  const mustStop = () => {
    if (jobContext && jobContext.status !== 'running') stopped = 'canceled';
    else if (clock() >= deadline) stopped = 'time';
    return stopped !== null;
  };

  const ask = async (userId: number) => {
    // A restored account keeps the votes it has now.
    const deletedAt = await deletedAtNow(userId);
    if (!deletedAt) {
      counts.restored += 1;
      retry.delete(userId);
      return;
    }
    counts.checked += 1;
    let removed = 0;
    let wasOwed = false;
    let answer = await erase(userId);
    for (let attempt = 1; answer.outcome === 'owed' && attempt < OWED_ATTEMPTS; attempt++) {
      wasOwed = true;
      await pause(OWED_PAUSE_MS);
      answer = await erase(userId);
    }
    if (answer.outcome === 'done') {
      removed = answer.removed;
      counts.removed += answer.removed;
      counts.records += answer.records;
      retry.delete(userId);
      owed = null;
    } else if (answer.outcome === 'owed') {
      wasOwed = true;
      retry.delete(userId);
      owed = userId;
    } else {
      retry.add(userId);
    }
    if (answer.outcome === 'unavailable' || answer.outcome === 'no-route') {
      unavailableInARow += 1;
      if (unavailableInARow >= MAX_UNAVAILABLE) stopped = 'unavailable';
    } else {
      unavailableInARow = 0;
    }

    // On `owed` the votes were removed by that call and the repeat counts 0, so both raise it.
    const age = clock() - Date.parse(deletedAt);
    if (age > LATE_AFTER_MS && (removed > 0 || wasOwed)) {
      logToAxiom({
        type: 'error',
        name: 'feature-page-votes-late-erase',
        message: 'An account deleted more than 14 days ago may still have had feature page votes',
        payload: { removed, owed: wasOwed, ageDays: Math.floor(age / DAY_MS) },
      });
    }
  };

  const askNew = async () => {
    caughtUp = false;
    for (;;) {
      const page = await deletedAccountsAfter(at);
      if (page.length === 0) {
        caughtUp = true;
        return;
      }
      for (const account of page) {
        if (stopped || mustStop()) return;
        if (retry.size >= maxRetries) {
          stopped = 'retry-list-full';
          return;
        }
        await ask(account.id);
        at = { deletedAt: account.deletedAt, id: account.id };
      }
    }
  };

  const askRetries = async () => {
    for (const userId of new Set([...state.retry, ...(state.owed ? [state.owed] : [])])) {
      if (!retry.has(userId) && owed !== userId) continue;
      if (mustStop()) return;
      await ask(userId);
      if (stopped) return;
    }
  };

  if (retry.size >= maxRetries) {
    await askRetries();
    if (!stopped) await askNew();
  } else {
    await askNew();
    if (!stopped || stopped === 'retry-list-full') {
      const full = stopped;
      stopped = null;
      await askRetries();
      stopped ??= full;
    }
    // Deletions that came while the retries ran.
    if (!stopped) await askNew();
  }

  const unfinished = retry.size + (owed === null ? 0 : 1);
  return {
    state: {
      // A caught-up run that found nobody in the overlap keeps its place instead of drifting back.
      place: caughtUp && isBefore(at, state.place) ? state.place : at,
      behind: !caughtUp,
      retry: [...retry],
      owed,
    },
    result: { ...counts, unfinished, stopped, done: caughtUp && !stopped && unfinished === 0 },
  };
}

const startAt = (deletedAt: string): State => ({
  place: { deletedAt, id: 0 },
  behind: true,
  retry: [],
  owed: null,
});

export async function eraseVotesOfDeletedAccounts(options: RunOptions = {}) {
  const stored = await dbKV.get<State>(VOTE_ERASE_STATE_KEY);
  const { state, result } = await runFrom(stored ?? startAt(FIRST_PAGE_LIVE), options);
  await dbKV.set(VOTE_ERASE_STATE_KEY, state);
  if (result.done) {
    const [, beat] = await getJobDate(VOTE_ERASE_HEARTBEAT_KEY);
    await beat();
  }
  return result;
}

type SinceState = State & { since: string; finished?: boolean };

export async function eraseVotesOfAccountsDeletedSince(
  since: Date,
  { restart = false, ...options }: RunOptions & { restart?: boolean } = {}
) {
  const start = since.toISOString();
  const stored = await dbKV.get<SinceState>(VOTE_ERASE_SINCE_STATE_KEY);
  const resumes = !restart && stored?.since === start && !stored.finished;
  const { state, result } = await runFrom(resumes ? stored : startAt(start), options);
  // `behind` always: this run has a fixed start and covers no overlap. A finished one starts over.
  await dbKV.set<SinceState>(VOTE_ERASE_SINCE_STATE_KEY, {
    ...state,
    behind: true,
    since: start,
    finished: result.done,
  });
  return result;
}

const querySchema = z.object({
  since: z.iso.datetime({ offset: true }).optional(),
  restart: z.literal('1').optional(),
});

export const eraseVotesOfDeletedAccountsJob = createJob(
  JOB_NAME,
  '27 * * * *',
  async (jobContext) => {
    const query = querySchema.safeParse({
      since: jobContext.req?.query.since,
      restart: jobContext.req?.query.restart,
    });
    if (!query.success)
      throw new Error('since must be an ISO date and time with a zone, restart must be 1');
    const { restart } = query.data;
    const since = query.data.since ? new Date(query.data.since) : undefined;
    if (since && since.getTime() > Date.now()) throw new Error('since is in the future');
    if (restart && !since) throw new Error('restart needs since');

    // No heartbeat, so a lost setting shows up as a stalled job.
    if (!isFeaturePagesSignerConfigured()) return { skipped: 'not configured' };

    const result = since
      ? await eraseVotesOfAccountsDeletedSince(since, { restart: !!restart, jobContext })
      : await eraseVotesOfDeletedAccounts({ jobContext });
    logToAxiom({
      type: 'info',
      name: JOB_NAME,
      payload: { mode: since ? 'since' : 'hourly', ...result },
    });
    // Thrown so the job counts as failed; the state is already stored. Running out of time is not a
    // failure: the next run goes on, and a job that never catches up is seen by the heartbeat.
    if (!since && (result.unfinished > 0 || (result.stopped && result.stopped !== 'time')))
      throw new Error(
        `${result.unfinished} account(s) unfinished, stopped: ${result.stopped ?? 'no'}`
      );
    return result;
  }
);

/** Hourly: logs an error when no run of the job above has finished for 26 hours. */
export async function checkVoteEraseHeartbeat(now = new Date()) {
  const [last, beat] = await getJobDate(VOTE_ERASE_HEARTBEAT_KEY);
  if (last.getTime() === 0) {
    // Never finished yet: the 26 hours count from this first check.
    await beat(now);
    return { fresh: true };
  }
  if (now.getTime() - last.getTime() <= STALLED_AFTER_MS) return { fresh: true };
  logToAxiom({
    type: 'error',
    name: 'feature-page-votes-erase-stalled',
    message: `${JOB_NAME} has not finished a run since ${last.toISOString()}: it is not running, it errors, it is behind, or Feature Pages is not configured.`,
  });
  return { fresh: false };
}

export const eraseVotesHeartbeatJob = createJob(`${JOB_NAME}-heartbeat`, '57 * * * *', () =>
  checkVoteEraseHeartbeat()
);
