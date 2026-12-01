import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  isFlipt: vi.fn(async () => true),
  fetch: vi.fn(async () => new Response(null, { status: 204 })),
}));

vi.mock('~/server/flipt/client', () => ({
  isFlipt: mocks.isFlipt,
  FLIPT_FEATURE_FLAGS: { CHALLENGE_PLATFORM_ENABLED: 'challenge-platform-enabled' },
}));
// LOGGING is read by createLogger at module load, so it has to be here even though the alert
// webhook is the only value this suite cares about.
vi.mock('~/env/server', () => ({
  env: { DISCORD_WEBHOOK_MOD_ALERTS: 'https://discord.test/webhook', LOGGING: [] },
}));
vi.mock('~/server/jobs/job', () => ({
  createJob: (name: string, cron: string, fn: () => Promise<unknown>) => ({ name, cron, run: fn }),
}));

import { challengeHealthCheckJob } from '~/server/jobs/challenge-health-check';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { PGlite } from '@electric-sql/pglite';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';

type Health = {
  hasUpcoming: boolean;
  hasRecent: boolean;
  nextScheduledAt: Date | null;
  lastActivatedAt: Date | null;
};

const healthy: Health = {
  hasUpcoming: true,
  hasRecent: true,
  nextScheduledAt: new Date('2026-09-01T00:00:00Z'),
  lastActivatedAt: new Date('2026-08-31T00:00:00Z'),
};

const isHealthQuery = (strings: unknown) =>
  Array.isArray(strings) && strings.join('').includes('"hasUpcoming"');

/** The schedule query gets `row`; the stuck-completion queries get nothing stuck. */
function answerWith(row: Partial<Health>) {
  dbMock.dbRead.$queryRaw.mockImplementation((async (strings: unknown) =>
    isHealthQuery(strings) ? [{ ...healthy, ...row }] : []) as never);
}

/** The tagged-template args the job actually hands the database: [strings, ...binds]. */
function queryCall() {
  const [strings, ...binds] = dbMock.dbRead.$queryRaw.mock.calls[0] as [string[], ...unknown[]];
  return { sql: strings.join('?'), binds };
}

function warnings() {
  return loggingMock.logToAxiom.mock.calls
    .map(([arg]) => arg as { type?: string; name?: string; message?: string })
    .filter((arg) => arg.name === 'challenge-health-check' && arg.type === 'warning');
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', mocks.fetch);
  mocks.isFlipt.mockResolvedValue(true);
  answerWith({});
});

describe('challenge-health-check query shape', () => {
  // The 2026-08-28..31 false alarms were entirely inside this SQL, so mocking $queryRaw cannot
  // reach them. What IS reachable is the arguments the job sends: assert those, not the constants,
  // so a revert of either decision fails here rather than in Discord four hours later.
  it('gives the recent-start window more than the 24h challenge cadence', async () => {
    await challengeHealthCheckJob.run();

    const { binds } = queryCall();
    const windowHours = binds.find((b) => typeof b === 'number' && b !== 48);
    expect(windowHours).toBeGreaterThan(24);
  });

  it('counts a started challenge in any post-activation state, never Scheduled', async () => {
    await challengeHealthCheckJob.run();

    const statuses = queryCall().binds.find(Array.isArray) as string[];
    // Scheduled past its own startsAt is the failure this job watches for — counting it would
    // make the check unfalsifiable.
    expect(statuses).not.toContain('Scheduled');
    // The outgoing challenge is routinely mid-completion when this job reads at the 00:00 tick.
    expect(statuses).toEqual(expect.arrayContaining(['Active', 'Completing', 'Completed']));
  });

  it('drives the recent-start check off that status list, not an Active literal', async () => {
    await challengeHealthCheckJob.run();

    const hasRecentArm = queryCall().sql.split('AS "hasUpcoming"')[1].split('AS "hasRecent"')[0];
    expect(hasRecentArm).not.toMatch(/status\s*=\s*'Active'/);
    expect(hasRecentArm).toMatch(/status::text\s*=\s*ANY\(/);
  });
});

describe('challenge-health-check alerting', () => {
  it('stays quiet when a challenge started and one is scheduled', async () => {
    const result = await challengeHealthCheckJob.run();

    expect(result).toMatchObject({ healthy: true });
    expect(warnings()).toHaveLength(0);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('alerts when nothing started inside the window', async () => {
    answerWith({ hasRecent: false, lastActivatedAt: null });

    const result = await challengeHealthCheckJob.run();

    expect(result).toMatchObject({ healthy: false, failures: 1 });
    expect(warnings()[0].message).toContain('Not started');
    expect(mocks.fetch).toHaveBeenCalledOnce();
  });

  it('alerts when the schedule ahead is empty', async () => {
    answerWith({ hasUpcoming: false, nextScheduledAt: null });

    const result = await challengeHealthCheckJob.run();

    expect(result).toMatchObject({ healthy: false, failures: 1 });
    expect(warnings()[0].message).toContain('Not prepared');
  });

  it('reports both conditions in one alert', async () => {
    answerWith({ hasUpcoming: false, hasRecent: false });

    const result = await challengeHealthCheckJob.run();

    expect(result).toMatchObject({ healthy: false, failures: 2 });
    expect(mocks.fetch).toHaveBeenCalledOnce();
  });

  it('skips entirely when the challenge platform is off', async () => {
    mocks.isFlipt.mockResolvedValue(false);

    const result = await challengeHealthCheckJob.run();

    expect(result).toMatchObject({ skipped: true });
    expect(dbMock.dbRead.$queryRaw).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});

describe('challenge-health-check stuck completions (#3841)', () => {
  // The two stuck-completion queries run against real SQL; the schedule query stays healthy.
  let db: PGlite | undefined;
  afterEach(async () => {
    await db?.close();
    db = undefined;
  });
  async function withChallenges(rows: string) {
    db = new PGlite();
    await db.exec(`
      CREATE TYPE "ChallengeStatus" AS ENUM ('Scheduled', 'Active', 'Completing', 'Completed', 'Cancelled');
      CREATE TABLE "Challenge" (id int, status "ChallengeStatus", "endsAt" timestamptz, metadata jsonb);
      INSERT INTO "Challenge" VALUES ${rows};
    `);
    const raw = pgliteRaw(db);
    dbMock.dbRead.$queryRaw.mockImplementation((async (strings: never, ...values: never[]) =>
      isHealthQuery(strings) ? [healthy] : raw.queryRaw(strings, ...values)) as never);
  }
  const attempts = (n: unknown) =>
    `'${JSON.stringify({
      completion: { attempts: n, lastAttemptAt: '2026-12-01T00:00:30.000Z' },
    })}'`;

  it('tells mods about a challenge that failed 3+ times, and not one that failed twice', async () => {
    await withChallenges(`
      (1, 'Completing', now() - interval '1 day', ${attempts(3)}),
      (2, 'Completing', now() - interval '1 day', ${attempts(2)}),
      (3, 'Completed', now() - interval '1 day', ${attempts(9)}),
      (4, 'Completing', now() - interval '1 day', ${attempts('7')})
    `);

    const result = await challengeHealthCheckJob.run();

    expect(result).toMatchObject({ healthy: false, failures: 1 });
    const message = warnings()[0].message ?? '';
    expect(message).toContain('Completion failing');
    expect(message).toContain('#1 (Completing, 3 attempts');
    expect(message).not.toMatch(/#2 |#3 |#4 /);
    expect(mocks.fetch).toHaveBeenCalledOnce();
  });

  it('tells mods about an ended challenge no run has claimed', async () => {
    await withChallenges(`
      (5, 'Active', now() - interval '5 hours', NULL),
      (6, 'Active', now() - interval '3 hours', NULL),
      (7, 'Active', now() + interval '1 day', NULL)
    `);

    const result = await challengeHealthCheckJob.run();

    expect(result).toMatchObject({ healthy: false, failures: 1 });
    const message = warnings()[0].message ?? '';
    expect(message).toContain('Not completed');
    expect(message).toMatch(/still Active: 5\. /);
  });

  it('says so when the alert could not be delivered', async () => {
    await withChallenges(`(5, 'Active', now() - interval '5 hours', NULL)`);
    mocks.fetch.mockResolvedValueOnce(new Response(null, { status: 500 }));

    await challengeHealthCheckJob.run();

    const errors = loggingMock.logToAxiom.mock.calls
      .map(([arg]) => arg as { type?: string; name?: string })
      .filter((arg) => arg.name === 'challenge-health-check' && arg.type === 'error');
    expect(errors).toHaveLength(1);
  });
});
