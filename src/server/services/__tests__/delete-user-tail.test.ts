import { PGlite } from '@electric-sql/pglite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { envMock } from '~/__tests__/mocks/env.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { SearchIndexUpdateQueueAction } from '~/server/common/enums';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import type * as KyselyDb from '~/server/db/kyselyDb';
import type * as SessionInvalidation from '~/server/auth/session-invalidation';
import type * as HatSync from '~/server/events/points/sync';
import type * as PaddleService from '~/server/services/paddle.service';
import type * as StripeService from '~/server/services/stripe.service';
import type * as UserRestrictionService from '~/server/services/user-restriction.service';
import { userBasicCache, userFollowsCache } from '~/server/redis/caches';
import { usersSearchIndex } from '~/server/search-index';

/**
 * `deleteUser` commits the soft delete, then ran three unguarded awaits (follow-cache bust,
 * search-index queue, basic-data refresh) AHEAD of the subscription cancels and
 * `invalidateSession`. Any one of them throwing skipped all of those, leaving a deleted account
 * with a live subscription and a live cached session that its owner could not sign in to end.
 */

const { cancelSubscription, cancelSubscriptionPlan, invalidateSession, closeRestrictions } =
  vi.hoisted(() => ({
    cancelSubscription: vi.fn(),
    cancelSubscriptionPlan: vi.fn(),
    invalidateSession: vi.fn(),
    closeRestrictions: vi.fn(),
  }));

vi.mock('~/server/services/stripe.service', async (importOriginal) => ({
  ...(await importOriginal<typeof StripeService>()),
  cancelSubscription,
}));
vi.mock('~/server/services/paddle.service', async (importOriginal) => ({
  ...(await importOriginal<typeof PaddleService>()),
  cancelSubscriptionPlan,
}));
vi.mock('~/server/services/user-restriction.service', async (importOriginal) => ({
  ...(await importOriginal<typeof UserRestrictionService>()),
  closeGenerationRestrictionsOfDeletedAccount: closeRestrictions,
}));
vi.mock('~/server/auth/session-invalidation', async (importOriginal) => ({
  ...(await importOriginal<typeof SessionInvalidation>()),
  invalidateSession,
}));

// The run-authorization revoke goes through kyselyWrite to this PGlite's runner table. Each statement
// on that table is recorded as the 'runnerAuthorizations' step, and fails when `fail` is set.
const runnerDb = vi.hoisted(() => ({
  pg: undefined as unknown as PGlite,
  fail: false,
  onRunnerSql: (): void => undefined,
}));
vi.mock('~/server/db/kyselyDb', async (importOriginal) => ({
  ...(await importOriginal<typeof KyselyDb>()),
  kyselyWrite: pgliteKysely(
    () =>
      ({
        query: async (sql: string, params: unknown[]) => {
          if (sql.includes('runner_run_authorizations')) {
            runnerDb.onRunnerSql();
            if (runnerDb.fail) throw new Error('db down');
          }
          return runnerDb.pg.query(sql, params);
        },
      } as unknown as PGlite)
  ),
}));

const hatSync = vi.hoisted(() => ({ owner: vi.fn() }));
vi.mock('~/server/events/points/sync', async (importOriginal) => ({
  ...(await importOriginal<typeof HatSync>()),
  syncOwnerEventHats: hatSync.owner,
}));

import * as UserService from '~/server/services/user.service';

const USER_ID = 42;

const deleteUser = () =>
  UserService.deleteUser({ id: USER_ID, username: 'gone' } as Parameters<
    typeof UserService.deleteUser
  >[0]);

/** Every post-commit step, in the order it ran. A step that rejects is still recorded. */
let ran: string[] = [];
const record = (step: string) => async () => void ran.push(step);

const ALL_STEPS = [
  'session',
  'runnerAuthorizations',
  'stripe',
  'follows',
  'search',
  'basicData',
  'restrictions',
  'paddle',
];

beforeAll(async () => {
  runnerDb.pg = await PGlite.create();
});
afterAll(async () => {
  await runnerDb.pg.close();
});

beforeEach(async () => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  ran = [];
  runnerDb.fail = false;
  runnerDb.onRunnerSql = () => void ran.push('runnerAuthorizations');
  await runnerDb.pg.exec(`DROP TABLE IF EXISTS runner_run_authorizations;
    CREATE TABLE runner_run_authorizations (
      id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, runner_client_id TEXT NOT NULL,
      revoked_at TIMESTAMPTZ, revoked_reason TEXT
    )`);
  await runnerDb.pg.query(
    `INSERT INTO runner_run_authorizations (id, user_id, runner_client_id, revoked_at, revoked_reason)
     VALUES ('a1', $1, 'runner-a', NULL, NULL), ('a2', $1, 'runner-b', NULL, NULL),
            ('o1', $2, 'runner-a', NULL, NULL)`,
    [USER_ID, USER_ID + 1]
  );
  dbMock.dbWrite.user.findFirst.mockResolvedValue({ id: USER_ID, meta: {} });
  dbMock.dbWrite.user.update.mockResolvedValue({});
  dbMock.dbWrite.model.updateMany.mockResolvedValue({ count: 0 });
  dbMock.dbWrite.account.deleteMany.mockResolvedValue({ count: 0 });
  dbMock.dbWrite.session.deleteMany.mockResolvedValue({ count: 0 });
  dbMock.dbWrite.userEngagement.deleteMany.mockResolvedValue({ count: 0 });
  dbMock.dbWrite.userProfile.deleteMany.mockResolvedValue({ count: 0 });
  dbMock.dbWrite.userLink.deleteMany.mockResolvedValue({ count: 0 });
  invalidateSession.mockImplementation(record('session'));
  cancelSubscription.mockImplementation(record('stripe'));
  cancelSubscriptionPlan.mockImplementation(record('paddle'));
  closeRestrictions.mockImplementation(record('restrictions'));
  vi.spyOn(userFollowsCache, 'bust').mockImplementation(record('follows'));
  vi.spyOn(usersSearchIndex, 'queueUpdate').mockImplementation(record('search') as never);
  vi.spyOn(userBasicCache, 'refresh').mockImplementation(record('basicData') as never);
});

describe('deleteUser refuses a non-positive id', () => {
  it.each([-1, 0])('refuses user %i before reading or writing anything', async (id) => {
    dbMock.dbWrite.user.findFirst.mockResolvedValue({ id, meta: {} });
    await expect(
      UserService.deleteUser({ id, username: 'gone' } as Parameters<
        typeof UserService.deleteUser
      >[0])
    ).rejects.toThrow('Invalid user id');
    expect(dbMock.dbWrite.user.findFirst).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.$transaction).not.toHaveBeenCalled();
  });
});

describe('deleteUser — the post-commit tail is unskippable', () => {
  it('runs every step once, the session first and Paddle last', async () => {
    await deleteUser();

    // Paddle last: its client has no timeout, so anything after it could wait on a hang.
    expect(ran).toEqual(ALL_STEPS);
    expect(invalidateSession).toHaveBeenCalledWith(USER_ID, 'moderation');
    expect(cancelSubscriptionPlan).toHaveBeenCalledWith({ userId: USER_ID });
    // Update would re-index the deleted account instead of removing it.
    expect(usersSearchIndex.queueUpdate).toHaveBeenCalledWith([
      { id: USER_ID, action: SearchIndexUpdateQueueAction.Delete },
    ]);
  });

  it.each([
    ['follows', () => vi.spyOn(userFollowsCache, 'bust')],
    ['search', () => vi.spyOn(usersSearchIndex, 'queueUpdate')],
    ['basicData', () => vi.spyOn(userBasicCache, 'refresh')],
  ])('a rejecting %s step skips nothing and reports success', async (step, spy) => {
    spy().mockImplementation((async () => {
      ran.push(step);
      throw new Error('redis down');
    }) as never);

    await expect(deleteUser()).resolves.toBeDefined();

    expect(ran).toEqual(ALL_STEPS);
  });

  // Delete is reversible (restoreUser); a restored account must not get them back.
  it("revokes the account's run authorizations for every runner", async () => {
    await deleteUser();

    const { rows } = await runnerDb.pg.query<{ id: string; revoked_reason: string | null }>(
      'SELECT id, revoked_reason FROM runner_run_authorizations ORDER BY id'
    );
    expect(rows).toEqual([
      { id: 'a1', revoked_reason: 'deleted' },
      { id: 'a2', revoked_reason: 'deleted' },
      { id: 'o1', revoked_reason: null },
    ]);
  });

  it('a failing run-authorization revoke still runs every other step', async () => {
    runnerDb.fail = true;

    await expect(deleteUser()).resolves.toBeDefined();

    expect(ran).toEqual(ALL_STEPS);
  });

  // The review queue hides deleted accounts, so a case left Pending is never ruled on.
  it("closes the account's pending restrictions", async () => {
    await deleteUser();

    expect(closeRestrictions).toHaveBeenCalledWith(USER_ID);
  });

  // Before the status migration is applied the write fails; a deletion must not fail with it.
  it('a failing restriction close still runs every other step and reports success', async () => {
    closeRestrictions.mockImplementation(async () => {
      ran.push('restrictions');
      throw new Error('invalid input value for enum "UserRestrictionStatus"');
    });

    await expect(deleteUser()).resolves.toBeDefined();

    expect(ran).toEqual(ALL_STEPS);
  });

  it('a failing Stripe cancel still runs every other step', async () => {
    cancelSubscription.mockImplementation(async () => {
      ran.push('stripe');
      throw new Error('stripe down');
    });

    await expect(deleteUser()).resolves.toBeDefined();

    expect(ran).toEqual(ALL_STEPS);
  });

  it('a failing session invalidation still runs every other step', async () => {
    invalidateSession.mockImplementation(async () => {
      ran.push('session');
      throw new Error('redis down');
    });

    await expect(deleteUser()).resolves.toBeDefined();

    expect(ran).toEqual(ALL_STEPS);
  });

  it('logs a swallowed Stripe failure under the name its alert already watches', async () => {
    // Once swallowed, this log line is the only trace of a deleted account still billing.
    cancelSubscription.mockRejectedValue(new Error('stripe down'));

    await deleteUser();

    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'cancel-stripe-subscription',
        type: 'error',
        source: 'deleteUser',
        userId: USER_ID,
        message: 'stripe down',
      })
    );
  });

  it('asks Stripe to drop our subscription row only once the cancel is confirmed', async () => {
    await deleteUser();

    expect(cancelSubscription).toHaveBeenCalledWith({ userId: USER_ID, removeRecord: true });
  });
});

describe('deleteUser -> live event hats', () => {
  it('takes a deleted owner’s hats off after the delete commits', async () => {
    await deleteUser();
    expect(hatSync.owner.mock.calls).toEqual([[USER_ID]]);
    expect(hatSync.owner.mock.invocationCallOrder[0]).toBeGreaterThan(
      dbMock.dbWrite.$transaction.mock.invocationCallOrder[0]
    );
  });
});

describe("deleteUser — the account's feature page votes", () => {
  const HUB = 'https://hub.test';
  const SIGNER = 'http://signer.internal';
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
  /** The auth hub and the data platform, the only hosts a deletion may reach here. */
  const platform = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
  const [session, ...otherSteps] = ALL_STEPS;

  beforeEach(() => {
    vi.stubEnv('AUTH_JWT_ISSUER', HUB);
    // `@civitai/auth` keeps the first issuer it reads; deleteUser imports the service on demand.
    vi.resetModules();
    vi.stubGlobal('fetch', platform);
    installFakeCacheRedis();
    envMock.set({
      FEATURE_PAGES_SIGNER_URL: SIGNER,
      FEATURE_PAGES_CLIENT_ID: 'client-id',
      FEATURE_PAGES_CLIENT_SECRET: 'client-secret',
    });
    platform.mockImplementation(async (url) => {
      if (url === `${HUB}/api/auth/oauth/token`)
        return json({ access_token: 'token', expires_in: 900 });
      if (url !== `${SIGNER}/internal/votes/erase`) throw new Error(`unexpected fetch ${url}`);
      ran.push('votes');
      return json({ ok: true, removed: 0, records: 0 });
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    envMock.reset();
    vi.resetModules();
  });

  it('asks the platform to erase them, once the session is ended', async () => {
    await deleteUser();
    expect(ran).toEqual([session, 'votes', ...otherSteps]);
    const [, init] = platform.mock.calls.find(([url]) => url.startsWith(SIGNER)) ?? [];
    expect(JSON.parse(String(init?.body))).toEqual({ uid: USER_ID });
  });

  // The call has its own timeout, but minting its token does not count towards it.
  it('a token that never comes holds the subscription cancels for 3 seconds at most', async () => {
    // Loaded first, so only the deletion itself runs on the fake timers.
    await import('~/server/services/feature-pages.service');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const minting = new Promise<void>((resolve) => {
        platform.mockImplementation(() => {
          setImmediate(resolve);
          return new Promise(() => undefined);
        });
      });
      const deletion = deleteUser();
      await minting;
      expect(ran).toEqual([session]);
      await vi.advanceTimersByTimeAsync(3000);
      vi.useRealTimers();
      await expect(deletion).resolves.toBeDefined();
      expect(ran).toEqual(ALL_STEPS);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a platform that fails changes nothing else, and logs no user id', async () => {
    platform.mockRejectedValue(new Error('down'));
    await expect(deleteUser()).resolves.toBeDefined();
    expect(ran).toEqual(ALL_STEPS);
    const lines = loggingMock.logToAxiom.mock.calls.map(([line]: unknown[]) => line);
    expect(lines).toContainEqual(expect.objectContaining({ message: 'signer call failed' }));
    expect(lines).not.toContainEqual(expect.objectContaining({ name: 'erase-feature-page-votes' }));
  });

  it('asks nothing where Feature Pages is not configured', async () => {
    envMock.reset();
    await deleteUser();
    expect(platform).not.toHaveBeenCalled();
    expect(ran).toEqual(ALL_STEPS);
  });
});
