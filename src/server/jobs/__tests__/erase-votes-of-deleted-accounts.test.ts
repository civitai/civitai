import { readFileSync } from 'fs';
import path from 'path';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { envMock } from '~/__tests__/mocks/env.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import type { FeaturePageVoteErasure } from '~/server/services/feature-pages.service';

const kv = vi.hoisted(() => ({ rows: new Map<string, string>(), failNextSet: false }));
vi.mock('~/server/db/db-helpers', () => ({
  dbKV: {
    get: async (key: string) => {
      const value = kv.rows.get(key);
      return value === undefined ? undefined : JSON.parse(value);
    },
    set: async (key: string, value: unknown) => {
      if (kv.failNextSet) {
        kv.failNextSet = false;
        throw new Error('db down');
      }
      kv.rows.set(key, JSON.stringify(value));
    },
  },
}));

// `@civitai/auth` keeps the first issuer it reads, and test files share a worker.
const HUB = 'https://hub.test';
vi.stubEnv('AUTH_JWT_ISSUER', HUB);
vi.resetModules();
const {
  checkVoteEraseHeartbeat,
  eraseVotesHeartbeatJob,
  eraseVotesOfAccountsDeletedSince,
  eraseVotesOfDeletedAccounts,
  eraseVotesOfDeletedAccountsJob,
  VOTE_ERASE_HEARTBEAT_KEY,
  VOTE_ERASE_SINCE_STATE_KEY,
  VOTE_ERASE_STATE_KEY,
} = await import('~/server/jobs/erase-votes-of-deleted-accounts');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2027-02-10T12:00:00.000Z');

let db: PGlite;
let now: number;
/** Votes the platform holds, by account. */
let votes: Map<number, number>;
/** What the platform answers for an account, when it is not `done`. */
let answers: Map<number, FeaturePageVoteErasure['outcome']>;
let asked: number[];
/** The platform's answer to one call. The job tests reach it over HTTP, through the real service. */
const erase = vi.fn<(id: number) => Promise<FeaturePageVoteErasure>>();

const SIGNER = 'http://signer.internal';
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
async function platform(url: string, init: RequestInit) {
  if (url === `${HUB}/api/auth/oauth/token`)
    return json(200, { access_token: 'token', expires_in: 900 });
  if (url !== `${SIGNER}/internal/votes/erase`) throw new Error(`unexpected fetch ${url}`);
  const answer = await erase(JSON.parse(String(init.body)).uid);
  if (answer.outcome === 'done')
    return json(200, { ok: true, removed: answer.removed, records: answer.records });
  if (answer.outcome === 'owed') return json(503, { code: 'rewrite_owed' });
  if (answer.outcome === 'no-route') return json(404, { code: 'not_found' });
  if (answer.outcome === 'unavailable') return json(502, { code: 'unavailable' });
  return json(400, { code: 'invalid' });
}
const configure = () =>
  envMock.set({
    FEATURE_PAGES_SIGNER_URL: SIGNER,
    FEATURE_PAGES_CLIENT_ID: 'client-id',
    FEATURE_PAGES_CLIENT_SECRET: 'client-secret',
  });

const done = (removed = 0): FeaturePageVoteErasure => ({
  outcome: 'done',
  removed,
  records: removed,
});

const setUser = (id: number, deletedAt: number | null) =>
  db.query(
    `INSERT INTO "User" (id, "deletedAt") VALUES ($1, $2::timestamp(3))
     ON CONFLICT (id) DO UPDATE SET "deletedAt" = EXCLUDED."deletedAt"`,
    [id, deletedAt === null ? null : new Date(deletedAt).toISOString()]
  );

const options = { erase, clock: () => now, pause: async () => undefined };
const hourly = (extra = {}) => eraseVotesOfDeletedAccounts({ ...options, ...extra });
const since = (from: number, extra = {}) =>
  eraseVotesOfAccountsDeletedSince(new Date(from), { ...options, ...extra });
/** 30 seconds a call, so 8 accounts fit in a run. */
const slow = async (id: number) => {
  now += 30_000;
  return erase(id);
};
const linesNamed = (name: string) =>
  loggingMock.logToAxiom.mock.calls
    .map(([line]: unknown[]) => line as Record<string, unknown>)
    .filter((line) => line.name === name);
const lateLines = () => linesNamed('feature-page-votes-late-erase');

beforeAll(async () => {
  db = await PGlite.create();
  await db.exec(`CREATE TABLE "User" (id int PRIMARY KEY, "deletedAt" timestamp(3))`);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  vi.resetModules();
  await db.close();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  envMock.reset();
});

beforeEach(async () => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  await db.exec('DELETE FROM "User"');
  kv.rows.clear();
  kv.failNextSet = false;
  now = NOW;
  votes = new Map();
  answers = new Map();
  asked = [];
  vi.stubGlobal('fetch', vi.fn(platform));
  installFakeCacheRedis();
  configure();
  erase.mockReset();
  erase.mockImplementation(async (id: number) => {
    asked.push(id);
    const outcome = answers.get(id) ?? 'done';
    if (outcome === 'owed') {
      votes.delete(id);
      return { outcome };
    }
    if (outcome !== 'done') return { outcome };
    const removed = votes.get(id) ?? 0;
    votes.delete(id);
    return done(removed);
  });
  dbMock.dbWrite.$queryRaw.mockImplementation(
    async (strings: TemplateStringsArray, ...values: unknown[]) =>
      (
        await db.query(
          strings.reduce((sql, part, i) => sql + (i === 0 ? '' : `$${i}`) + part, ''),
          values
        )
      ).rows
  );
  dbMock.dbWrite.keyValue.findUnique.mockImplementation(
    async ({ where }: { where: { key: string } }) => {
      const value = kv.rows.get(where.key);
      return value === undefined ? null : { key: where.key, value: JSON.parse(value) };
    }
  );
  dbMock.dbWrite.keyValue.upsert.mockImplementation(
    async ({ where, create }: { where: { key: string }; create: { value: unknown } }) => {
      kv.rows.set(where.key, JSON.stringify(create.value));
      return { key: where.key, value: create.value };
    }
  );
});

describe('hourly run', () => {
  it('asks for deleted accounts only, and only since the first page went public', async () => {
    await setUser(1, Date.parse('2026-12-15T23:59:00Z'));
    await setUser(2, Date.parse('2026-12-16T00:00:00Z'));
    await setUser(3, NOW - DAY);
    await setUser(4, null);
    votes.set(3, 2);

    expect(await hourly()).toMatchObject({ checked: 2, removed: 2, unfinished: 0, done: true });
    expect(asked).toEqual([2, 3]);
  });

  it('erases a vote that lands hours after the deletion', async () => {
    await setUser(1, NOW - 10 * 60_000);
    await hourly();
    votes.set(1, 1);
    // Another account moves the place on; the overlap still reaches back.
    now += 3 * HOUR;
    await setUser(2, now - 60_000);

    expect(await hourly()).toMatchObject({ removed: 1, done: true });
    expect(votes.size).toBe(0);
  });

  it('past the overlap, leaves an account alone', async () => {
    await setUser(1, NOW - 8 * HOUR);
    await setUser(2, NOW - 60_000);
    await hourly();
    asked = [];
    await hourly();
    expect(asked).toEqual([2]);
  });

  it('keeps the votes of an account restored between the list and the call', async () => {
    await setUser(1, NOW - 2 * HOUR);
    await setUser(2, NOW - HOUR);
    votes.set(2, 1);
    erase.mockImplementationOnce(async () => {
      await setUser(2, null);
      return done();
    });

    expect(await hourly()).toMatchObject({ checked: 1, restored: 1, removed: 0, done: true });
    expect(votes.get(2)).toBe(1);
  });

  it('passes over an unfinished account, asks it again next run, and drops it once done', async () => {
    await setUser(1, NOW - 30 * HOUR);
    await setUser(2, NOW - HOUR);
    votes.set(1, 1);
    answers.set(1, 'refused');

    expect(await hourly()).toMatchObject({ unfinished: 1, stopped: null, done: false });
    expect(asked).toContain(2);

    answers.clear();
    expect(await hourly()).toMatchObject({ removed: 1, unfinished: 0, done: true });
    asked = [];
    await hourly();
    expect(asked).toEqual([2]);
  });

  it('drops a restored account from the retry list without asking for it', async () => {
    await setUser(1, NOW - 30 * HOUR);
    answers.set(1, 'refused');
    await hourly();
    await setUser(1, null);
    asked = [];

    expect(await hourly()).toMatchObject({ restored: 1, unfinished: 0, done: true });
    expect(asked).toEqual([]);
  });

  it.each(['refused', 'owed'] as const)(
    'three %s in a row do not keep the next account from being asked',
    async (outcome) => {
      for (const id of [1, 2, 3, 4]) await setUser(id, NOW - (10 - id) * HOUR);
      for (const id of [1, 2, 3]) answers.set(id, outcome);
      votes.set(4, 1);

      await hourly();
      expect(votes.size).toBe(0);
    }
  );

  it.each(['unavailable', 'no-route'] as const)(
    'three %s in a row stop the run, and nobody is lost',
    async (outcome) => {
      for (const id of [1, 2, 3, 4, 5]) {
        await setUser(id, NOW - (40 - id) * HOUR);
        answers.set(id, outcome);
        votes.set(id, 1);
      }
      expect(await hourly()).toMatchObject({ stopped: 'unavailable', done: false });
      expect(asked).toEqual([1, 2, 3]);

      answers.clear();
      expect(await hourly()).toMatchObject({ removed: 5, done: true });
      expect(votes.size).toBe(0);
    }
  );

  it('one later success, for any account, finishes what was owed', async () => {
    await setUser(1, NOW - 3 * HOUR);
    await setUser(2, NOW - 2 * HOUR);
    answers.set(1, 'owed');
    expect(await hourly()).toMatchObject({ unfinished: 0, done: true });

    kv.rows.clear();
    answers.set(2, 'owed');
    expect(await hourly()).toMatchObject({ unfinished: 1, done: false });
    answers.clear();
    expect(await hourly()).toMatchObject({ unfinished: 0, done: true });
  });

  it('asks an owed account again before it moves on', async () => {
    await setUser(1, NOW - HOUR);
    erase.mockResolvedValueOnce({ outcome: 'owed' }).mockResolvedValueOnce(done());
    expect(await hourly()).toMatchObject({ done: true });
    expect(erase).toHaveBeenCalledTimes(2);
  });

  it('with a full retry list, still asks the list, so a stuck account cannot block it', async () => {
    for (const id of [1, 2, 3, 4, 5]) {
      await setUser(id, NOW - (40 - id) * HOUR);
      answers.set(id, 'refused');
      votes.set(id, 1);
    }
    expect(await hourly({ maxRetries: 3 })).toMatchObject({
      unfinished: 3,
      stopped: 'retry-list-full',
      done: false,
    });

    // The platform recovers, but the account at the place always fails.
    answers = new Map([[4, 'refused']]);
    await hourly({ maxRetries: 3 });
    expect([...votes.keys()]).toEqual([4]);
  });

  it('works off a backlog longer than a run, also behind an account that always fails', async () => {
    for (let id = 1; id <= 30; id++) {
      await setUser(id, NOW - 5 * HOUR + id * 60_000);
      votes.set(id, 1);
    }
    answers.set(1, 'refused');
    expect(await hourly({ erase: slow })).toMatchObject({ checked: 8, stopped: 'time' });
    for (let run = 0; run < 4; run++) await hourly({ erase: slow });
    expect([...votes.keys()]).toEqual([1]);
  });

  it('a run that stops inside the overlap goes on from there', async () => {
    for (let id = 1; id <= 12; id++) await setUser(id, NOW - 2 * HOUR + id * 60_000);
    await hourly();
    for (let id = 1; id <= 12; id++) votes.set(id, 1);
    await hourly({ erase: slow });
    expect(votes.size).toBe(4);
    await hourly({ erase: slow });
    expect(votes.size).toBe(0);
  });

  it('stops and stores its place when the caller has gone', async () => {
    await setUser(1, NOW - 2 * HOUR);
    await setUser(2, NOW - HOUR);
    const jobContext = { status: 'running' as 'running' | 'canceled' };
    const leaving = async (id: number) => {
      jobContext.status = 'canceled';
      return erase(id);
    };
    expect(await hourly({ jobContext, erase: leaving })).toMatchObject({
      stopped: 'canceled',
      done: false,
    });
    asked = [];
    await hourly();
    expect(asked).toEqual([2]);
  });

  it('a crash before the state is stored repeats work and loses nobody', async () => {
    await setUser(1, NOW - 30 * HOUR);
    answers.set(1, 'refused');
    votes.set(1, 1);
    kv.failNextSet = true;
    await expect(hourly()).rejects.toThrow('db down');
    expect(kv.rows.has(VOTE_ERASE_STATE_KEY)).toBe(false);

    answers.clear();
    expect(await hourly()).toMatchObject({ removed: 1, done: true });
  });
});

describe('late erase', () => {
  it.each([
    [13, 0],
    [15, 1],
  ])('votes removed %i days after the deletion raise %i line(s)', async (days, lines) => {
    await setUser(4242, NOW - days * DAY);
    votes.set(4242, 1);
    await hourly();
    expect(lateLines()).toHaveLength(lines);
    if (lines)
      expect(lateLines()[0]).toMatchObject({
        payload: { removed: 1, owed: false, ageDays: days },
      });
  });

  it.each([
    [13, 0],
    [15, 1],
  ])(
    'owed, then done with 0, %i days after the deletion raises %i line(s)',
    async (days, lines) => {
      await setUser(4242, NOW - days * DAY);
      erase.mockResolvedValueOnce({ outcome: 'owed' }).mockResolvedValueOnce(done(0));
      await hourly();
      expect(lateLines()).toHaveLength(lines);
      if (lines) expect(lateLines()[0]).toMatchObject({ payload: { removed: 0, owed: true } });
    }
  );

  it('is raised in the run that saw owed, also when the platform finishes in a later one', async () => {
    await setUser(4242, NOW - 15 * DAY);
    answers.set(4242, 'owed');
    await hourly();
    expect(lateLines()).toHaveLength(1);
  });

  it('an account without votes raises nothing', async () => {
    await setUser(4242, NOW - 15 * DAY);
    await hourly();
    expect(asked).toEqual([4242]);
    expect(lateLines()).toHaveLength(0);
  });
});

describe('run from a date', () => {
  it('asks for everyone since then, keeps the hourly state, and starts over once finished', async () => {
    await setUser(1, NOW - 3 * DAY);
    await setUser(2, NOW - DAY);
    await hourly();
    const before = kv.rows.get(VOTE_ERASE_STATE_KEY);

    // Two restores of the same backup, each with the votes back.
    for (let restore = 0; restore < 2; restore++) {
      votes.set(1, 1).set(2, 1);
      expect(await since(NOW - 2 * DAY)).toMatchObject({ checked: 1, removed: 1, done: true });
      expect(votes.has(1)).toBe(true);
    }
    expect(kv.rows.get(VOTE_ERASE_STATE_KEY)).toBe(before);
  });

  it('answers done: false while unfinished, then goes on; restart or a new date begins again', async () => {
    for (const id of [1, 2, 3]) await setUser(id, NOW - (10 - id) * HOUR);
    answers.set(2, 'refused');
    expect(await since(NOW - DAY)).toMatchObject({ checked: 3, unfinished: 1, done: false });

    asked = [];
    await since(NOW - DAY);
    expect(asked).toEqual([2]);

    asked = [];
    await since(NOW - DAY, { restart: true });
    expect(asked).toEqual([1, 2, 3]);

    asked = [];
    await since(NOW - 2 * DAY);
    expect(asked).toEqual([1, 2, 3]);
  });

  it('is done only after accounts deleted while it ran were asked too', async () => {
    await setUser(1, NOW - HOUR);
    await setUser(2, null);
    votes.set(2, 1);
    erase.mockImplementationOnce(async () => {
      await setUser(2, NOW);
      return done();
    });
    expect(await since(NOW - DAY)).toMatchObject({ checked: 2, removed: 1, done: true });
  });
});

describe('accounts deleted while the retries run', () => {
  it('are asked before the run is done', async () => {
    await setUser(1, NOW - 30 * HOUR);
    // Moves the place on, so the next run asks for account 1 from its retry list only.
    await setUser(3, NOW - HOUR);
    answers.set(1, 'refused');
    await hourly();
    asked = [];
    await setUser(2, null);
    votes.set(2, 1);
    const deletesDuringRetry = async (id: number) => {
      if (id === 1) {
        await setUser(2, NOW);
        return done();
      }
      return erase(id);
    };
    expect(await hourly({ erase: deletesDuringRetry })).toMatchObject({ removed: 1, done: true });
    expect(asked).toEqual([3, 2]);
  });
});

describe('the job', () => {
  const run = (query: Record<string, string> = {}) =>
    eraseVotesOfDeletedAccountsJob.run({ req: { query } as never }).result;

  it('fails when an account stays unfinished, after storing its state', async () => {
    await setUser(4242, NOW - HOUR);
    answers.set(4242, 'refused');
    await expect(run()).rejects.toThrow('1 account(s) unfinished');
    expect(kv.rows.get(VOTE_ERASE_STATE_KEY)).toContain('4242');
    expect(kv.rows.has(VOTE_ERASE_HEARTBEAT_KEY)).toBe(false);
  });

  it('a run from a date does not fail for that, and never beats the heartbeat', async () => {
    await setUser(4242, NOW - HOUR);
    answers.set(4242, 'refused');
    const query = { since: new Date(NOW - DAY).toISOString() };
    await expect(run(query)).resolves.toMatchObject({ done: false, unfinished: 1 });
    answers.clear();
    await expect(run(query)).resolves.toMatchObject({ done: true });
    expect(kv.rows.has(VOTE_ERASE_HEARTBEAT_KEY)).toBe(false);
  });

  it('reads the zone of since', async () => {
    await run({ since: '2026-12-20T00:00:00+02:00' });
    expect(JSON.parse(kv.rows.get(VOTE_ERASE_SINCE_STATE_KEY) ?? '{}').since).toBe(
      '2026-12-19T22:00:00.000Z'
    );
  });

  it.each<Record<string, string>>([
    { since: '2026-12-20T00:00:00' },
    { since: '2026-12-20' },
    { since: '' },
    { since: '2999-01-01T00:00:00Z' },
    { restart: '1' },
    { since: '2026-12-20T00:00:00Z', restart: 'yes' },
  ])('refuses %o and asks nobody', async (query) => {
    await setUser(1, NOW - HOUR);
    await expect(run(query)).rejects.toThrow(/since|restart/);
    expect(asked).toEqual([]);
  });

  it('without the platform settings, asks nobody and beats no heartbeat', async () => {
    await setUser(1, NOW - HOUR);
    envMock.reset();
    await expect(run()).resolves.toEqual({ skipped: 'not configured' });
    expect(asked).toEqual([]);
    expect(kv.rows.size).toBe(0);
  });

  it('logs no user id, whatever the outcome', async () => {
    for (const outcome of ['done', 'owed', 'refused', 'unavailable', 'no-route'] as const) {
      kv.rows.clear();
      await setUser(4242, NOW - 20 * DAY);
      votes.set(4242, 1);
      answers.set(4242, outcome);
      await run().catch(() => undefined);
    }
    const logged = JSON.stringify(loggingMock.logToAxiom.mock.calls);
    expect(logged).toContain('feature-page-votes-late-erase');
    expect(logged).toContain('job-error');
    expect(logged).not.toContain('4242');
  });

  // The entry in the array IS the scheduling. Read as source: importing the route pulls in every job.
  it('is registered in the jobs array the scheduler reads, with its heartbeat check', () => {
    const source = readFileSync(
      path.resolve(__dirname, '../../../pages/api/webhooks/run-jobs/[[...run]].ts'),
      'utf8'
    );
    const start = source.indexOf('export const jobs: Job[] = [');
    expect(start).toBeGreaterThan(-1);
    const array = source.slice(start, source.indexOf('];', start));
    expect(array).toContain('eraseVotesOfDeletedAccountsJob,');
    expect(array).toContain('eraseVotesHeartbeatJob,');
    expect(eraseVotesOfDeletedAccountsJob.name).toBe('erase-votes-of-deleted-accounts');
    expect(eraseVotesHeartbeatJob.name).toBe('erase-votes-of-deleted-accounts-heartbeat');
  });
});

describe('heartbeat check', () => {
  const stalled = () => linesNamed('feature-page-votes-erase-stalled').length;

  it('counts from its first check, and logs once no run has finished for 26 hours', async () => {
    const at = (hours: number) => new Date(NOW + hours * HOUR);
    expect(await checkVoteEraseHeartbeat(at(0))).toEqual({ fresh: true });
    expect(await checkVoteEraseHeartbeat(at(25))).toEqual({ fresh: true });
    expect(stalled()).toBe(0);
    expect(await checkVoteEraseHeartbeat(at(27))).toEqual({ fresh: false });
    expect(stalled()).toBe(1);
  });

  it('a finished hourly run makes it fresh again', async () => {
    kv.rows.set(VOTE_ERASE_HEARTBEAT_KEY, String(NOW - 27 * HOUR));
    expect(await checkVoteEraseHeartbeat()).toEqual({ fresh: false });
    await hourly();
    expect(await checkVoteEraseHeartbeat()).toEqual({ fresh: true });
  });
});
