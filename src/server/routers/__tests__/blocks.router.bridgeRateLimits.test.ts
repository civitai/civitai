import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * ROUTER-LEVEL proof that each bridge procedure this change LIMITS actually REFUSES once its
 * limiter says no — clawgate #569, acceptance criterion 4.
 *
 * WHY THIS FILE EXISTS SEPARATELY FROM THE LIMITER'S OWN UNIT SUITE.
 * `src/server/utils/__tests__/block-catalog-rate-limit.test.ts` proves the BUCKET refuses past its
 * ceiling. That is a claim about the bucket. It says nothing about whether any procedure calls it,
 * or whether a procedure that calls it acts on the answer — "the helper is correct but nothing
 * calls it" is the exact shape of an inert guard, and a `checkBlock*RateLimit(...)` whose result is
 * computed and dropped type-checks perfectly. So these cases drive the REAL tRPC procedures with
 * the limiter stubbed to `{ allowed: false }` and assert the call is refused with
 * `TOO_MANY_REQUESTS`, i.e. the CODE, not just some throw.
 *
 * 🔴 THE CODE IS LOAD-BEARING, NOT DECORATION. Every one of these procedures throws for a dozen
 * other reasons, so an assertion of the form `.rejects.toThrow()` is satisfied by any of them and
 * would stay green with the limiter deleted. `toMatchObject({ code: 'TOO_MANY_REQUESTS' })` is the
 * thing only this limiter produces on these paths, and it is what makes the mutation
 * ("delete the `if (!rate.allowed) throw`") die for THIS guard's own reason rather than for a
 * neighbouring guard's.
 *
 * 🔴 AND THE FIXTURES REACH THE LIMITER. Each case sets up an otherwise-VALID call — a workflow the
 * viewer owns, an app-tagged record, the App Blocks flag on, the right consent scope — so no
 * earlier check can refuse it first. A case that is rejected upstream would pass with the limiter
 * absent, which is the unreachable-guard failure. Each describe carries a companion `allowed: true`
 * case as the control.
 *
 * ⚠️ WHAT THOSE CONTROLS DO AND DO NOT PROVE, because an earlier revision of this paragraph
 * oversold them. They prove the limiter is CONSULTED and does not refuse when it answers yes. They
 * do NOT prove the happy path works: `estimateWorkflow` and `updateUserSettings` both still throw
 * on their allowed path here (a missing model version, a missing `modelId` claim), because stubbing
 * those out is a different test's job. Where a control can assert a real returned value it does
 * (`pollWorkflow`, `cancelWorkflow`, `listMyWorkflows`, `getMyBuzzBalance`); where it cannot, it
 * says so rather than implying coverage it has not got.
 *
 * 🔴 `pollWorkflow` IS THE EXCEPTION, AND IT IS THE POINT. It does NOT throw when its bucket
 * refuses — it returns a non-terminal snapshot. The current hosts would also turn a thrown
 * TOO_MANY_REQUESTS into a non-terminal snapshot, but a host bundle loaded before that change turns
 * any throw into a TERMINAL `failed`, and the REST twin would answer 429; either ends the watch loop
 * on a generation the viewer has already paid for. So its cases assert the RETURNED SHAPE and the
 * absence of the orchestrator call, not an error code. See the procedure for the full reasoning.
 *
 * RED/GREEN MATRIX, measured rather than asserted — and the numbers below were WRONG in an earlier
 * revision of this file (it claimed 6 failed / 7 passed, on a "one failure per newly-limited
 * procedure" rule that misses the two procedures carrying two RED cases each, and its own
 * enumeration of the pass-both-ways set added to 5 rather than the 7 it asserted). Re-measure
 * rather than trusting this paragraph; the current figures are in the PR body.
 *
 * Mock strategy mirrors `blocks.router.workflowScope.test.ts`: every dependency stubbed at the
 * module boundary so the router runs in-process.
 */

const {
  mockVerifyBlockToken,
  mockParseSubjectUserId,
  mockGetOrchestratorToken,
  mockGetWorkflow,
  mockCancelWorkflow,
  mockSubmitWorkflow,
  mockQueryWorkflows,
  mockGetUserById,
  mockGetSessionUser,
  mockCheckBlockCatalogRateLimit,
  mockCheckBlockPublishRateLimit,
  mockCheckBlockPollRateLimit,
  mockCheckBlockEstimateCellsRateLimit,
  mockCheckBlockSubmitRateLimit,
  mockCheckBlockSubmitUserRateLimit,
  mockIsAppBlocksEnabled,
  mockIsAppBlocksAuthorEnabled,
  mockListMyBlockWorkflows,
  mockGetUserBuzzAccounts,
  mockResolveBlockInstance,
  mockReserveAppSpend,
} = vi.hoisted(() => ({
  mockVerifyBlockToken: vi.fn(),
  mockParseSubjectUserId: vi.fn(),
  mockGetOrchestratorToken: vi.fn(),
  mockGetWorkflow: vi.fn(),
  mockCancelWorkflow: vi.fn(),
  mockSubmitWorkflow: vi.fn(),
  mockQueryWorkflows: vi.fn(),
  mockGetUserById: vi.fn(),
  mockGetSessionUser: vi.fn(),
  mockCheckBlockCatalogRateLimit: vi.fn(async () => ({ allowed: true })),
  mockCheckBlockPublishRateLimit: vi.fn(async () => ({ allowed: true })),
  mockCheckBlockPollRateLimit: vi.fn(async () => ({ allowed: true })),
  mockCheckBlockEstimateCellsRateLimit: vi.fn(async () => ({ allowed: true })),
  mockCheckBlockSubmitRateLimit: vi.fn(async () => ({ allowed: true })),
  mockCheckBlockSubmitUserRateLimit: vi.fn(async () => ({ allowed: true })),
  mockIsAppBlocksEnabled: vi.fn(async () => true),
  mockIsAppBlocksAuthorEnabled: vi.fn(async () => true),
  mockListMyBlockWorkflows: vi.fn(async () => ({ items: [], nextCursor: null })),
  mockGetUserBuzzAccounts: vi.fn(async () => ({ blue: 11, green: 22, yellow: 33 })),
  mockResolveBlockInstance: vi.fn(async () => null),
  mockReserveAppSpend: vi.fn(async () => ({ allowed: true, dailyKey: null })),
}));

vi.mock('~/server/middleware/block-scope.middleware', () => ({
  verifyBlockToken: mockVerifyBlockToken,
  parseSubjectUserId: (...args: unknown[]) => mockParseSubjectUserId(...args),
}));
vi.mock('~/server/orchestrator/get-orchestrator-token', () => ({
  getOrchestratorToken: mockGetOrchestratorToken,
}));
vi.mock('~/server/services/orchestrator/workflows', () => ({
  queryWorkflows: mockQueryWorkflows,
  getWorkflow: mockGetWorkflow,
  cancelWorkflow: mockCancelWorkflow,
  submitWorkflow: mockSubmitWorkflow,
}));
vi.mock('~/server/services/blocks/block-workflows.service', () => ({
  blockWorkflowOwnedByAppUser: vi.fn(async () => true),
  upsertBlockWorkflowOnSubmit: vi.fn(async () => undefined),
  updateBlockWorkflowStatus: vi.fn(async () => undefined),
  listMyBlockWorkflows: (...a: unknown[]) => mockListMyBlockWorkflows(...(a as [])),
}));
vi.mock('~/server/services/blocks/app-spend-cap.service', () => ({
  reserveAppSpend: (...a: unknown[]) => mockReserveAppSpend(...(a as [])),
  refundAppSpend: vi.fn(async () => undefined),
  chargeAppSpendOverage: vi.fn(async () => undefined),
}));
vi.mock('~/server/services/blocks/custom-comfy-settle.service', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, settleCustomComfySpend: vi.fn(async () => undefined) };
});
vi.mock('~/server/services/blocks/user-app-surface.service', () => ({
  recordScopeInvocation: vi.fn(async () => undefined),
}));
vi.mock('~/server/services/user.service', () => ({ getUserById: mockGetUserById }));
vi.mock('~/server/auth/session-client', async () => ({
  sessionClient: {
    ...(await import('~/__tests__/mocks/session-client')).byIdReads((...args: unknown[]) =>
      mockGetSessionUser(...args)
    ),
  },
}));
vi.mock('~/server/services/app-blocks-flag', () => ({
  isAppBlocksEnabled: mockIsAppBlocksEnabled,
  isAppBlocksAuthorEnabled: mockIsAppBlocksAuthorEnabled,
}));
// Named-export mock rather than `importOriginal` spread: the real `buzz.service` transitively
// imports `image.service`, whose own import graph does not resolve under the unit project. The
// router binds exactly this one export from it.
vi.mock('~/server/services/buzz.service', () => ({
  getUserBuzzAccounts: (...a: unknown[]) => mockGetUserBuzzAccounts(...(a as [])),
}));
vi.mock('~/server/utils/block-catalog-rate-limit', () => ({
  checkBlockCatalogRateLimit: (...a: unknown[]) => mockCheckBlockCatalogRateLimit(...(a as [])),
  checkBlockPublishRateLimit: (...a: unknown[]) => mockCheckBlockPublishRateLimit(...(a as [])),
  checkBlockPostRateLimit: vi.fn(async () => ({ allowed: true })),
  checkBlockPostAppRateLimit: vi.fn(async () => ({ allowed: true })),
  // 🔴 Declared here even though it does not exist at this file's BASE. A `vi.mock` factory that
  // over-declares an export is harmless (the importer only binds what it names), and declaring it
  // is what lets the RED half of the matrix above be measured against the same file.
  checkBlockPollRateLimit: (...a: unknown[]) => mockCheckBlockPollRateLimit(...(a as [])),
  // The per-cell bucket `estimateWorkflowBatch` charges beside the catalog one. Absent at this
  // file's BASE, like the poll one above was, and declared for the same reason.
  checkBlockEstimateCellsRateLimit: (...a: unknown[]) =>
    mockCheckBlockEstimateCellsRateLimit(...(a as [])),
  checkBlockSubmitRateLimit: (...a: unknown[]) => mockCheckBlockSubmitRateLimit(...(a as [])),
  checkBlockSubmitUserRateLimit: (...a: unknown[]) =>
    mockCheckBlockSubmitUserRateLimit(...(a as [])),
}));
vi.mock('~/server/middleware.trpc', async () => {
  const { middleware } = await import('~/server/trpc');
  return { rateLimit: () => middleware(({ next }) => next()) };
});

import promClient from 'prom-client';
import { blocksRouter } from '../blocks.router';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { sfwBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { resetEnv, setEnv } from '~/__tests__/mocks/env.mock';

redisMock.redis.set.mockImplementation(async () => undefined);
redisMock.redis.incr.mockImplementation(async () => 1);
redisMock.redis.incrBy.mockImplementation(async () => 1);
redisMock.redis.decrBy.mockImplementation(async () => 0);
redisMock.redis.expire.mockImplementation(async () => true);
redisMock.redis.ttl.mockImplementation(async () => -1);
redisMock.sysRedis.incrBy.mockImplementation(async () => 0);
redisMock.sysRedis.decrBy.mockImplementation(async () => 0);
redisMock.sysRedis.expire.mockImplementation(async () => true);
redisMock.sysRedis.ttl.mockImplementation(async () => -1);

const VIEWER = 42;
const APP_ID = 'oac_01JQ8XG7YV2K4M6P8R0T2W4Y6B';
const APP_TAG = `app-block:${APP_ID}`;
const INSTANCE = 'bki_01JQ8XG7YV2K4M6P8R0T2W4Y6C';
/** The orchestrator's own id shape: `<owning userId>-<yyyyMMddHHmmssfff>`. */
const OWN_ID = `${VIEWER}-20260915120000000`;

/**
 * 🔴 PAIRWISE-DISTINCT FIXTURE FIELDS, and distinct from every constant these assertions name, so
 * an `allowed: true` control cannot be satisfied by a stub returning a shared value.
 */
function workflowFixture(over: Record<string, unknown> = {}) {
  return {
    id: OWN_ID,
    status: 'processing',
    createdAt: '2026-09-15T12:00:00.000Z',
    cost: { total: 13 },
    steps: [],
    tags: ['civitai', 'app-block', APP_TAG],
    ...over,
  };
}

function validClaims(over: Record<string, unknown> = {}) {
  return {
    iss: 'civitai',
    aud: 'civitai-app-block',
    sub: `user:${VIEWER}`,
    iat: 0,
    exp: 0,
    jti: 'jti_test',
    blockId: 'pixel-poet',
    appId: APP_ID,
    appBlockId: 'apb_01JQ8XG7YV2K4M6P8R0T2W4Y6A',
    blockInstanceId: INSTANCE,
    // Both runtime scopes: these cases exercise generation procs AND the buzz self-read, and a
    // scope check ahead of the limiter would refuse before it could be reached.
    ctx: { slotId: 'none', entityType: 'none' },
    scopes: ['ai:write:budgeted', 'buzz:read:self'],
    buzzBudget: 50,
    maxBrowsingLevel: sfwBrowsingLevelsFlag,
    ...over,
  };
}

function validBody(over: Record<string, unknown> = {}) {
  return {
    kind: 'textToImage' as const,
    modelId: 7,
    modelVersionId: 99,
    params: { prompt: 'a cat', quantity: 1 },
    ...over,
  };
}

function fakeCtx() {
  return {
    acceptableOrigin: true,
    user: undefined,
    apiKeyId: null,
    tokenScope: TokenScope.Full,
    req: { headers: {} } as never,
    res: { setHeader: () => undefined } as never,
    cache: { edgeTTL: 0 },
    features: { canViewNsfw: false, isBlue: false, isGreen: false, isGreenSession: false } as never,
    track: undefined,
  };
}

const caller = () => blocksRouter.createCaller(fakeCtx() as never);

/** What a refused bucket returns — the real `BlockCatalogRateLimitResult` shape. */
const REFUSED = { allowed: false as const, retryAfterSeconds: 7 };

beforeEach(() => {
  // Only the submit's account-restriction read gets a row; other user reads keep the default.
  dbMock.dbWrite.user.findUnique.mockImplementation((async (args: {
    select?: Record<string, boolean>;
  }) =>
    Object.keys(args.select ?? {})
      .sort()
      .join() === 'bannedAt,muted'
      ? { muted: false, bannedAt: null }
      : undefined) as never);
  for (const fn of [
    mockVerifyBlockToken,
    mockParseSubjectUserId,
    mockGetOrchestratorToken,
    mockGetWorkflow,
    mockCancelWorkflow,
    mockSubmitWorkflow,
    mockQueryWorkflows,
    mockGetUserById,
    mockGetSessionUser,
    mockCheckBlockCatalogRateLimit,
    mockCheckBlockPublishRateLimit,
    mockCheckBlockPollRateLimit,
    mockCheckBlockSubmitRateLimit,
    mockCheckBlockSubmitUserRateLimit,
    mockIsAppBlocksEnabled,
    mockIsAppBlocksAuthorEnabled,
    mockListMyBlockWorkflows,
    mockGetUserBuzzAccounts,
    mockResolveBlockInstance,
    mockReserveAppSpend,
  ]) {
    fn.mockReset();
  }
  resetEnv();
  // The real orchestrator, i.e. per-user tokens and per-user workflow ids — the `dev` default
  // short-circuits the viewer binding, which would change which guard refuses first.
  setEnv({ ORCHESTRATOR_MODE: 'prod' });
  mockIsAppBlocksEnabled.mockImplementation(async () => true);
  mockIsAppBlocksAuthorEnabled.mockImplementation(async () => true);
  mockGetUserById.mockResolvedValue({ id: VIEWER, isModerator: false, tier: 'free' });
  mockGetSessionUser.mockResolvedValue({ id: VIEWER, isModerator: false, tier: 'free' });
  mockParseSubjectUserId.mockImplementation((sub: string) => (sub === 'anon' ? null : VIEWER));
  mockGetOrchestratorToken.mockResolvedValue('orch_token');
  mockCheckBlockCatalogRateLimit.mockResolvedValue({ allowed: true });
  mockCheckBlockPublishRateLimit.mockResolvedValue({ allowed: true });
  mockCheckBlockPollRateLimit.mockResolvedValue({ allowed: true });
  mockCheckBlockSubmitRateLimit.mockResolvedValue({ allowed: true });
  mockCheckBlockSubmitUserRateLimit.mockResolvedValue({ allowed: true });
  mockVerifyBlockToken.mockResolvedValue(validClaims());
  mockCancelWorkflow.mockResolvedValue(undefined);
  mockGetWorkflow.mockResolvedValue(workflowFixture());
  mockListMyBlockWorkflows.mockResolvedValue({ items: [], nextCursor: null });
  mockGetUserBuzzAccounts.mockResolvedValue({ blue: 11, green: 22, yellow: 33 });
  mockResolveBlockInstance.mockResolvedValue(null);
  mockReserveAppSpend.mockResolvedValue({ allowed: true, dailyKey: null });
  dbMock.dbRead.appBlock.findUnique.mockResolvedValue({ status: 'approved' });
});

afterEach(() => {
  resetEnv();
});

describe('blocks.pollWorkflow — the POLL bucket', () => {
  it('SHEDS THE WORK past the ceiling — no orchestrator read, no settle, no fee reversal', async () => {
    mockCheckBlockPollRateLimit.mockResolvedValue(REFUSED);

    const result = await caller().pollWorkflow({ blockToken: 'tok', workflowId: OWN_ID });

    // The point of the bucket: everything expensive is skipped.
    expect(mockGetWorkflow).not.toHaveBeenCalled();
    expect(mockGetOrchestratorToken).not.toHaveBeenCalled();
    expect(result.snapshot.workflowId).toBe(OWN_ID);
  });

  it('🔴 DOES NOT THROW, and returns a NON-TERMINAL status — a throw would kill a paid generation', async () => {
    // 🔴 THE REGRESSION THIS FILE EXISTS FOR, pinned as a VALUE rather than a shape. A host bundle
    // loaded before the hosts classified poll errors wraps this mutation in
    // `catch (err) { send('WORKFLOW_STATUS', failureSnapshot(err)) }`, and `failureSnapshot`
    // returns `status: 'failed'` — a member of the SDK's TERMINAL set; the REST twin would answer
    // 429. Either way a thrown refusal ends the watch loop on a generation whose Buzz is already
    // spent and which the orchestrator is still running.
    //
    // Asserting "does not throw" alone would be satisfied by a throw-free path that returned
    // `failed` anyway, which is the same bug. The status is checked against the terminal set by
    // value, so any future edit that returns a terminal status here goes red.
    const TERMINAL = ['succeeded', 'failed', 'expired', 'canceled'];
    mockCheckBlockPollRateLimit.mockResolvedValue(REFUSED);

    const result = await caller().pollWorkflow({ blockToken: 'tok', workflowId: OWN_ID });

    // 🔴 THIS LINE IS WHAT STOPS THE CASE BEING VACUOUS, and it was added after measuring that it
    // WAS. With no limiter at all the poll simply succeeds, returns the fixture's non-terminal
    // `processing` and the caller's own id, and every assertion below passes — an invariant guard
    // wearing a regression guard's name. Requiring that the orchestrator was NOT read is the only
    // part that cannot be true unless the limiter refused.
    expect(mockGetWorkflow).not.toHaveBeenCalled();
    expect(TERMINAL).not.toContain(result.snapshot.status);
    // And the id must be the caller's own, non-empty: the SDK's inbound validator DROPS a
    // snapshot with an empty workflowId, which hangs the block to its transport timeout instead
    // of letting it re-poll — the failure mode `failureSnapshot`'s own docblock records.
    expect(result.snapshot.workflowId).toBe(OWN_ID);
    expect(result.snapshot.workflowId).not.toBe('');
  });

  it('charges the POLL bucket keyed on the install AND the viewer, not the catalog one', async () => {
    await caller().pollWorkflow({ blockToken: 'tok', workflowId: OWN_ID });

    // 🔴 THE VIEWER HALF IS ASSERTED, not just the instance. `blockInstanceId` is
    // `page_<appBlockId>` for a page app — shared by every viewer of it — so a key without the
    // viewer would make this an app-wide poll ceiling and one viewer's generations would be
    // throttled by strangers'. A call asserted on the instance alone cannot see that.
    expect(mockCheckBlockPollRateLimit).toHaveBeenCalledWith(INSTANCE, VIEWER);
    // The whole argument for a dedicated bucket is that a generation in flight must not be able
    // to exhaust a catalog read's allowance.
    expect(mockCheckBlockCatalogRateLimit).not.toHaveBeenCalled();
  });

  // The refusal is a poll the host could not serve, and says so: without `throttled` it is
  // indistinguishable from a real non-terminal snapshot, and a block would wipe its queue/ETA/
  // progress display on every shed poll. Pinned as the WHOLE object.
  // `rateLimit` is the meta a thrown refusal by the same limit carries, so the block can read
  // when to retry without a 429 (see the comment on the return).
  it('a shed poll answers exactly { workflowId, status: processing, throttled: true, rateLimit }', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-04T05:06:07.000Z'));
    try {
      mockCheckBlockPollRateLimit.mockResolvedValue(REFUSED);

      const result = await caller().pollWorkflow({ blockToken: 'tok', workflowId: OWN_ID });

      expect(result).toStrictEqual({
        snapshot: {
          workflowId: OWN_ID,
          status: 'processing',
          throttled: true,
          rateLimit: {
            retryAfterSeconds: 7,
            retryAt: '2026-03-04T05:06:14.000Z',
            id: 'apps.poll',
            kind: 'abuse',
          },
        },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a served poll carries no `throttled` key at all', async () => {
    const result = await caller().pollWorkflow({ blockToken: 'tok', workflowId: OWN_ID });
    expect(result.snapshot.status).toBe('processing');
    expect('throttled' in result.snapshot).toBe(false);
  });

  it('INVARIANT GUARD — an allowed poll still returns its snapshot', async () => {
    const result = await caller().pollWorkflow({ blockToken: 'tok', workflowId: OWN_ID });
    // Distinct from every other fixture value in this file: a constant-returning stub cannot
    // satisfy this by coincidence.
    expect(result.snapshot.cost).toEqual({ total: 13 });
  });
});

describe('blocks.cancelWorkflow — the asymmetry with cancelAppWorkflow, resolved', () => {
  it('SHEDS THE WORK past the ceiling — no orchestrator PATCH, no re-read', async () => {
    mockCheckBlockCatalogRateLimit.mockResolvedValue(REFUSED);

    const result = await caller().cancelWorkflow({ blockToken: 'tok', workflowId: OWN_ID });

    expect(mockCancelWorkflow).not.toHaveBeenCalled();
    expect(mockGetWorkflow).not.toHaveBeenCalled();
    expect(result.snapshot.workflowId).toBe(OWN_ID);
  });

  it('🔴 DOES NOT THROW, and returns a NON-TERMINAL status — the poll insight applied here', async () => {
    // 🔴 THE FINDING THAT ALMOST SHIPPED. An earlier revision of this change threw
    // TOO_MANY_REQUESTS here while carefully returning from `pollWorkflow`, as though the hazard
    // were about polling. It is about the HOST WRAPPER, and both cancel hosts have the identical
    // one: `catch (err) => send('WORKFLOW_CANCELED', { snapshot: failureSnapshot(err) })`, and
    // `failureSnapshot` returns `status: 'failed'` — terminal. A block cancelling a RUNNING, PAID
    // workflow while the shared bucket is exhausted would be told two false things at once: that
    // the workflow had finished, and that its cancel had been carried out.
    //
    // Asserted by VALUE against the terminal set, and paired with the absence of the PATCH, so it
    // cannot pass on a path that returns `failed` or on one that cancelled anyway.
    const TERMINAL = ['succeeded', 'failed', 'expired', 'canceled'];
    mockCheckBlockCatalogRateLimit.mockResolvedValue(REFUSED);

    const result = await caller().cancelWorkflow({ blockToken: 'tok', workflowId: OWN_ID });

    expect(TERMINAL).not.toContain(result.snapshot.status);
    expect(result.snapshot.workflowId).not.toBe('');
    expect(mockCancelWorkflow).not.toHaveBeenCalled();
  });

  // Same placeholder, same reason: the cancel was not issued and nothing was read.
  // `rateLimit` is the meta a thrown refusal by the same limit carries, so the block can read
  // when to retry without a 429 (see the comment on the return).
  it('a shed cancel answers exactly { workflowId, status: processing, throttled: true, rateLimit }', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-04T05:06:07.000Z'));
    try {
      mockCheckBlockCatalogRateLimit.mockResolvedValue(REFUSED);

      const result = await caller().cancelWorkflow({ blockToken: 'tok', workflowId: OWN_ID });

      expect(result).toStrictEqual({
        snapshot: {
          workflowId: OWN_ID,
          status: 'processing',
          throttled: true,
          rateLimit: {
            retryAfterSeconds: 7,
            retryAt: '2026-03-04T05:06:14.000Z',
            id: 'apps.catalog',
            kind: 'abuse',
          },
        },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a served cancel carries no `throttled` key at all', async () => {
    mockGetWorkflow.mockResolvedValue(workflowFixture({ status: 'canceled' }));
    const result = await caller().cancelWorkflow({ blockToken: 'tok', workflowId: OWN_ID });
    expect(result.snapshot.status).toBe('canceled');
    expect('throttled' in result.snapshot).toBe(false);
  });

  it('INVARIANT GUARD — an allowed cancel still reaches the orchestrator', async () => {
    await caller().cancelWorkflow({ blockToken: 'tok', workflowId: OWN_ID });
    expect(mockCancelWorkflow).toHaveBeenCalledTimes(1);
  });
});

describe('the two procedures whose limits were WITHDRAWN', () => {
  it('listMyWorkflows and updateUserSettings charge NO bucket — the decision, pinned', async () => {
    // 🔴 A REMOVAL NEEDS A GUARD AS MUCH AS AN ADDITION DOES. #569 limited both of these; its
    // round-0 audit withdrew both, because each limit's own written justification conceded a
    // margin of 10³–10⁴ — a ceiling that bounds nothing while spending an app-wide shared
    // allowance. Without this case, re-adding either is a silent one-line change; with it, the
    // re-adder has to come here and argue.
    //
    // The limiter is stubbed ALLOWING, so this cannot pass merely because a refusal was skipped —
    // it asserts the bucket is not consulted at all.
    await caller().listMyWorkflows({ blockToken: 'tok' });
    await caller()
      .updateUserSettings({ blockToken: 'tok', settings: { checkpointVersionId: 5 } })
      .catch(() => undefined);

    expect(mockCheckBlockCatalogRateLimit).not.toHaveBeenCalled();
    expect(mockCheckBlockPollRateLimit).not.toHaveBeenCalled();
    // …and the unlimited read still does its work.
    expect(mockListMyBlockWorkflows).toHaveBeenCalledTimes(1);
  });
});

describe('blocks.estimateWorkflow — above the kind branch', () => {
  it('REFUSES past the ceiling, with TOO_MANY_REQUESTS', async () => {
    mockCheckBlockCatalogRateLimit.mockResolvedValue(REFUSED);

    await expect(
      caller().estimateWorkflow({ blockToken: 'tok', body: validBody() })
    ).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    expect(mockSubmitWorkflow).not.toHaveBeenCalled();
  });

  it('REACHABILITY CONTROL — the limiter is consulted, and does not refuse when allowed', async () => {
    // The control the file header promises for every describe. It does NOT assert success (the
    // txt2img estimate needs far more of the world stubbed than this file provides) — it asserts
    // that the limiter was CONSULTED and that whatever refuses the call, it is not this limiter.
    // 🔴 NOT labelled an invariant guard: the `toHaveBeenCalledWith` half goes RED at base, where
    // no limiter is consulted at all, so this is regression coverage. Measuring that is what
    // caught two earlier cases in this file wearing the wrong label.
    await caller()
      .estimateWorkflow({ blockToken: 'tok', body: validBody() })
      .catch((e: { code?: string }) => {
        expect(e.code).not.toBe('TOO_MANY_REQUESTS');
      });
    expect(mockCheckBlockCatalogRateLimit).toHaveBeenCalledWith(INSTANCE);
  });

  it('refuses a customComfy estimate too — the branch that returns before the flag gate', async () => {
    // 🔴 THE PLACEMENT TEST, not a duplicate of the case above. `estimateWorkflow` returns early
    // for `kind: 'customComfy'` and `kind: 'step'`, BEFORE the point every other limiter in this
    // router sits at. A limiter placed at the house position would leave two of the three branches
    // unbounded while the txt2img case above stayed green — which is exactly the shape of a guard
    // whose description is wider than its implementation.
    mockCheckBlockCatalogRateLimit.mockResolvedValue(REFUSED);

    await expect(
      caller().estimateWorkflow({
        blockToken: 'tok',
        // A body that really PARSES. An invalid one is refused by `.input()` before the resolver
        // runs at all, which would make this case pass for a reason that has nothing to do with
        // the limiter — the unreachable-guard failure, arrived at through zod.
        body: { kind: 'customComfy', recipe: 'starter-comfy-txt2img', params: {} } as never,
      })
    ).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
  });
});

describe('blocks.estimateWorkflowBatch — one catalog token, plus the cells bucket', () => {
  // A body that really PARSES. Whether it PRICES is a different suite's job (this file stubs too
  // little of the world for that — `blocks.router.workflow.test.ts` pins the prices); what
  // matters here is that no cell is reached when a bucket refuses, and that the call RESOLVES
  // when both allow.
  const cell = { kind: 'customComfy', recipe: 'starter-comfy-txt2img', params: {} };

  beforeEach(() => {
    mockCheckBlockEstimateCellsRateLimit.mockReset();
    mockCheckBlockEstimateCellsRateLimit.mockResolvedValue({ allowed: true });
  });

  it('REFUSES when the CATALOG bucket refuses, before the cells bucket is charged', async () => {
    mockCheckBlockCatalogRateLimit.mockResolvedValue(REFUSED);

    await expect(
      caller().estimateWorkflowBatch({ blockToken: 'tok', bodies: [cell, cell] })
    ).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    expect(mockCheckBlockEstimateCellsRateLimit).not.toHaveBeenCalled();
    expect(mockSubmitWorkflow).not.toHaveBeenCalled();
  });

  it('REFUSES when the CELLS bucket refuses, with TOO_MANY_REQUESTS and no cell priced', async () => {
    // 🔴 THE BUCKET THAT MAKES WEIGHT 1 SAFE. The catalog bucket ALLOWS here, so the only thing
    // that can produce this code is the cells bucket: with it deleted, or its answer dropped,
    // the call returns a priced reply instead.
    mockCheckBlockEstimateCellsRateLimit.mockResolvedValue(REFUSED);

    await expect(
      caller().estimateWorkflowBatch({ blockToken: 'tok', bodies: [cell, cell, cell] })
    ).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    expect(mockCheckBlockCatalogRateLimit).toHaveBeenCalledTimes(1);
    expect(mockSubmitWorkflow).not.toHaveBeenCalled();
  });

  it('REACHABILITY CONTROL — both buckets allow, and the call resolves with one result per cell', async () => {
    const result = await caller().estimateWorkflowBatch({
      blockToken: 'tok',
      bodies: [cell, cell, cell],
    });
    // One token for the call, three cells for the cells bucket (install, count).
    expect(mockCheckBlockCatalogRateLimit).toHaveBeenCalledTimes(1);
    expect(mockCheckBlockCatalogRateLimit).toHaveBeenCalledWith(INSTANCE);
    expect(mockCheckBlockEstimateCellsRateLimit).toHaveBeenCalledTimes(1);
    expect(mockCheckBlockEstimateCellsRateLimit).toHaveBeenCalledWith(INSTANCE, 3);
    // It RESOLVED — a per-cell failure is a result, never a refusal of the call.
    expect(result.snapshots).toHaveLength(3);
    expect(result.aggregate.cellCount).toBe(3);
  });
});

describe('blocks.getMyBuzzBalance', () => {
  it('REFUSES past the ceiling, with TOO_MANY_REQUESTS, before the buzz service call', async () => {
    mockCheckBlockCatalogRateLimit.mockResolvedValue(REFUSED);

    await expect(caller().getMyBuzzBalance({ blockToken: 'tok' })).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    });
    expect(mockGetUserBuzzAccounts).not.toHaveBeenCalled();
  });

  it('INVARIANT GUARD — an allowed balance read still returns the three pools', async () => {
    const result = await caller().getMyBuzzBalance({ blockToken: 'tok' });
    // Pairwise-distinct pool values: a stub returning one number for all three cannot pass.
    expect(result).toEqual({ blue: 11, green: 22, yellow: 33 });
  });
});

describe('blocks.submitWorkflow — its own submit bucket, above every kind branch', () => {
  // The per-app series (the procedure-only bridge counter is retired); `validClaims().appBlockId`.
  async function refusals(bucket = 'submit'): Promise<number> {
    const metric = promClient.register.getSingleMetric(
      'civitai_app_block_rate_limit_refusals_total'
    ) as
      | { get(): Promise<{ values: Array<{ labels: Record<string, string>; value: number }> }> }
      | undefined;
    if (!metric) return 0;
    const { values } = await metric.get();
    return (
      values.find(
        (v) =>
          v.labels.app_block_id === 'apb_01JQ8XG7YV2K4M6P8R0T2W4Y6A' &&
          v.labels.surface === 'bridge' &&
          v.labels.bucket === bucket
      )?.value ?? 0
    );
  }

  it('REFUSES past the ceiling, with TOO_MANY_REQUESTS, before any spend is reserved', async () => {
    mockCheckBlockSubmitRateLimit.mockResolvedValue(REFUSED);
    const before = await refusals();

    await expect(
      caller().submitWorkflow({ blockToken: 'tok', body: validBody() })
    ).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    expect(mockReserveAppSpend).not.toHaveBeenCalled();
    expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    expect((await refusals()) - before).toBe(1);
  });

  it('REFUSES when the PER-USER bucket refuses, under its own counter label', async () => {
    // The per-install bucket ALLOWS here, so only the per-user bucket can produce this code.
    mockCheckBlockSubmitUserRateLimit.mockResolvedValue(REFUSED);
    const before = await refusals('submit-user');
    const beforeInstall = await refusals('submit');

    await expect(
      caller().submitWorkflow({
        blockToken: 'tok',
        body: { kind: 'customComfy', recipe: 'starter-comfy-txt2img', params: {} } as never,
      })
    ).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    expect(mockReserveAppSpend).not.toHaveBeenCalled();
    expect((await refusals('submit-user')) - before).toBe(1);
    expect((await refusals('submit')) - beforeInstall).toBe(0);
  });

  it('refuses a customComfy submit too — a kind that returns before the txt2img arm', async () => {
    mockCheckBlockSubmitRateLimit.mockResolvedValue(REFUSED);

    await expect(
      caller().submitWorkflow({
        blockToken: 'tok',
        // A body that really PARSES, so `.input()` cannot be what refuses it.
        body: { kind: 'customComfy', recipe: 'starter-comfy-txt2img', params: {} } as never,
      })
    ).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    expect(mockReserveAppSpend).not.toHaveBeenCalled();
  });

  it('REACHABILITY CONTROL — keyed on the install and the token subject, and does not refuse when allowed', async () => {
    // Does not assert success: the txt2img path needs more of the world than this file stubs.
    await caller()
      .submitWorkflow({ blockToken: 'tok', body: validBody() })
      .catch((e: { code?: string }) => {
        expect(e.code).not.toBe('TOO_MANY_REQUESTS');
      });
    expect(mockCheckBlockSubmitRateLimit).toHaveBeenCalledTimes(1);
    expect(mockCheckBlockSubmitRateLimit).toHaveBeenCalledWith(INSTANCE, `user:${VIEWER}`);
    expect(mockCheckBlockSubmitUserRateLimit).toHaveBeenCalledTimes(1);
    expect(mockCheckBlockSubmitUserRateLimit).toHaveBeenCalledWith(`user:${VIEWER}`);
    expect(mockCheckBlockCatalogRateLimit).not.toHaveBeenCalled();
    expect(mockCheckBlockPollRateLimit).not.toHaveBeenCalled();
  });

  it('refuses before the scope check: a token without the spend scope still charges the bucket', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ scopes: [] }));
    mockCheckBlockSubmitRateLimit.mockResolvedValue(REFUSED);

    await expect(
      caller().submitWorkflow({ blockToken: 'tok', body: validBody() })
    ).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
  });
});

describe('civitai_app_block_rate_limit_refusals_total — every bridge refusal names its app', () => {
  // `validClaims().appBlockId`, and unlike every other id in this file, so a label taken from the
  // wrong claim (appId, blockInstanceId) cannot match it.
  const APP_BLOCK_ID = 'apb_01JQ8XG7YV2K4M6P8R0T2W4Y6A';

  async function perApp(app: string, bucket: string): Promise<number> {
    const metric = promClient.register.getSingleMetric(
      'civitai_app_block_rate_limit_refusals_total'
    ) as
      | { get(): Promise<{ values: Array<{ labels: Record<string, string>; value: number }> }> }
      | undefined;
    if (!metric) return 0;
    const { values } = await metric.get();
    return (
      values.find(
        (v) =>
          v.labels.app_block_id === app &&
          v.labels.surface === 'bridge' &&
          v.labels.bucket === bucket
      )?.value ?? 0
    );
  }

  // [procedure, the limiter that refuses, bucket, the call]. Pins: one refusal per procedure,
  // on its own bucket, under the token's app, whichever way the procedure answers (throw or a
  // throttled snapshot).
  const CASES: Array<
    [string, { mockResolvedValue(v: unknown): unknown }, string, () => Promise<unknown>]
  > = [
    [
      'queryAppWorkflows',
      mockCheckBlockCatalogRateLimit,
      'catalog',
      () => caller().queryAppWorkflows({ blockToken: 'tok' }),
    ],
    [
      'pollWorkflow',
      mockCheckBlockPollRateLimit,
      'poll',
      () => caller().pollWorkflow({ blockToken: 'tok', workflowId: OWN_ID }),
    ],
    [
      'cancelWorkflow',
      mockCheckBlockCatalogRateLimit,
      'catalog',
      () => caller().cancelWorkflow({ blockToken: 'tok', workflowId: OWN_ID }),
    ],
    [
      'estimateWorkflow',
      mockCheckBlockCatalogRateLimit,
      'catalog',
      () => caller().estimateWorkflow({ blockToken: 'tok', body: validBody() }),
    ],
    [
      'submitWorkflow',
      mockCheckBlockSubmitRateLimit,
      'submit',
      () => caller().submitWorkflow({ blockToken: 'tok', body: validBody() }),
    ],
    [
      'getMyBuzzBalance',
      mockCheckBlockCatalogRateLimit,
      'catalog',
      () => caller().getMyBuzzBalance({ blockToken: 'tok' }),
    ],
  ];

  it.each(CASES)(
    '%s: one refusal moves {app, bridge, %s} by exactly one',
    async (_p, limiter, bucket, call) => {
      limiter.mockResolvedValue(REFUSED);
      const before = await perApp(APP_BLOCK_ID, bucket);

      await call().catch(() => undefined);

      expect((await perApp(APP_BLOCK_ID, bucket)) - before).toBe(1);
    }
  );

  it('a served call moves nothing', async () => {
    const before = await perApp(APP_BLOCK_ID, 'catalog');
    await caller().getMyBuzzBalance({ blockToken: 'tok' });
    expect((await perApp(APP_BLOCK_ID, 'catalog')) - before).toBe(0);
  });

  it('a DEV token is labelled dev, never its (possibly synthetic) app id', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ dev: true }));
    mockCheckBlockCatalogRateLimit.mockResolvedValue(REFUSED);
    const beforeDev = await perApp('dev', 'catalog');
    const beforeApp = await perApp(APP_BLOCK_ID, 'catalog');

    await caller()
      .queryAppWorkflows({ blockToken: 'tok' })
      .catch(() => undefined);

    expect((await perApp('dev', 'catalog')) - beforeDev).toBe(1);
    expect((await perApp(APP_BLOCK_ID, 'catalog')) - beforeApp).toBe(0);
  });
});
