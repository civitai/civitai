import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * ROUTER-LEVEL proof that `blocks.pollWorkflow`'s long poll is WIRED, not merely
 * implemented.
 *
 * `workflow.service.test.ts` proves `resolveBlockPollWaitSeconds` clamps
 * correctly — that is a statement about a function. It says nothing about
 * whether the procedure a block calls actually hands the resolved value to the
 * orchestrator, and "the clamp is correct but nothing calls it" is the exact
 * shape of an inert feature. So these drive the real tRPC procedure and assert
 * on the ARGUMENT `getWorkflow` received.
 *
 * The four cases the design review named are covered here end-to-end: a
 * workflow that completes inside the hold, one that does NOT (the orchestrator's
 * 202 → a non-terminal snapshot the caller re-arms on), a terminal failure, and
 * a cancellation.
 *
 * Mock strategy mirrors `blocks.router.textOutputModeration.test.ts`: every
 * dependency at the module boundary, so the router runs in-process.
 */

const {
  mockVerifyBlockToken,
  mockParseSubjectUserId,
  mockGetOrchestratorToken,
  mockQueryWorkflows,
  mockGetWorkflow,
  mockCancelWorkflow,
  mockSubmitWorkflow,
  mockGetUserById,
  mockGetSessionUser,
  mockCheckBlockCatalogRateLimit,
  mockIsAppBlocksEnabled,
  mockIsAppBlocksAuthorEnabled,
  mockUpdateBlockWorkflowStatus,
  mockSettleCustomComfySpend,
  mockAcquireHoldSlot,
  mockReleaseHoldSlot,
} = vi.hoisted(() => ({
  mockVerifyBlockToken: vi.fn(),
  mockParseSubjectUserId: vi.fn(),
  mockGetOrchestratorToken: vi.fn(),
  mockQueryWorkflows: vi.fn(),
  mockGetWorkflow: vi.fn(),
  mockCancelWorkflow: vi.fn(),
  mockSubmitWorkflow: vi.fn(),
  mockGetUserById: vi.fn(),
  mockGetSessionUser: vi.fn(),
  mockCheckBlockCatalogRateLimit: vi.fn(async () => ({ allowed: true })),
  mockIsAppBlocksEnabled: vi.fn(async () => true),
  mockIsAppBlocksAuthorEnabled: vi.fn(async () => true),
  mockUpdateBlockWorkflowStatus: vi.fn(async () => undefined),
  mockSettleCustomComfySpend: vi.fn(async () => undefined),
  mockAcquireHoldSlot: vi.fn(),
  mockReleaseHoldSlot: vi.fn(async () => undefined),
}));

vi.mock('~/server/utils/block-poll-hold-slots', () => ({
  acquireBlockPollHoldSlot: (...args: unknown[]) => mockAcquireHoldSlot(...args),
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
  updateBlockWorkflowStatus: mockUpdateBlockWorkflowStatus,
  listMyBlockWorkflows: vi.fn(async () => ({ items: [], nextCursor: null })),
}));
vi.mock('~/server/services/blocks/custom-comfy-settle.service', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, settleCustomComfySpend: mockSettleCustomComfySpend };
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
const { completeKeys } = vi.hoisted(() => {
  const group = (explicit: Record<string, string>, name: string): Record<string, string> =>
    new Proxy(explicit, {
      get: (t, k) =>
        k in t
          ? (t as Record<string, string>)[k as string]
          : typeof k === 'string'
          ? `mock:${name}:${k}`
          : (t as Record<string, string>)[k as string],
    });
  const completeKeys = (explicit: Record<string, Record<string, string>>) =>
    new Proxy(explicit, {
      get: (t, g) =>
        g in t
          ? group((t as Record<string, Record<string, string>>)[g as string], g as string)
          : typeof g === 'string'
          ? group({}, g)
          : (t as Record<string, Record<string, string>>)[g as string],
    });
  return { completeKeys };
});
vi.mock('~/server/services/app-blocks-flag', () => ({
  isAppBlocksEnabled: mockIsAppBlocksEnabled,
  isAppBlocksAuthorEnabled: mockIsAppBlocksAuthorEnabled,
}));
vi.mock('~/server/utils/block-catalog-rate-limit', () => ({
  checkBlockCatalogRateLimit: (...args: unknown[]) => mockCheckBlockCatalogRateLimit(...args),
  // `pollWorkflow` charges the DEDICATED `:poll:` bucket, not the catalog one — so this file,
  // which is entirely about poll, must declare it or every case throws on the missing export.
  checkBlockPollRateLimit: async () => ({ allowed: true }),
}));
vi.mock('~/server/middleware.trpc', async () => {
  const { middleware } = await import('~/server/trpc');
  return { rateLimit: () => middleware(({ next }) => next()) };
});

import { blocksRouter } from '../blocks.router';
// 🔴 STRUCTURALLY BLIND TO THE VIEWER HALF OF THE WORKFLOW SCOPE. This file never sets
// `ORCHESTRATOR_MODE`, so it runs under the schema default `'dev'` — the one mode in which
// `assertBlockWorkflowMintedForViewer` short-circuits. That is why ids like `wf_1` are fine here
// and would be refused in prod. A `pollWorkflow`/`cancelWorkflow` case cloned out of this file
// inherits that blindness while looking like coverage: set the mode explicitly, as
// blocks.router.workflowScope.test.ts does.

import { TokenScope } from '~/shared/constants/token-scope.constants';
import { sfwBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import {
  MAX_BLOCK_POLL_CONCURRENT_HOLDS,
  MAX_BLOCK_POLL_WAIT_SECONDS,
} from '~/server/services/blocks/workflow.service';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
const mockRedis = redisMock.redis;
const mockSysRedis = redisMock.sysRedis;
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
const mockDbRead = dbMock.dbRead;

// 🔴 PAIRWISE-DISTINCT FIXTURE FIELDS. Every workflow below differs in id,
// status AND cost, so a wiring bug that returns the wrong workflow — or a stub
// that returns a constant — cannot pass by coincidence.
// The producing app's provenance tag — `pollWorkflow`/`cancelWorkflow` scope on it, and these
// fixtures are about the long poll rather than about scoping.
const TAGS = ['app-block:oac_01JQ8XG7YV2K4M6P8R0T2W4Y6B'];
const RUNNING = {
  id: 'wf_running',
  status: 'processing',
  cost: { total: 11 },
  steps: [],
  tags: TAGS,
};
const SUCCEEDED = {
  id: 'wf_succeeded',
  status: 'succeeded',
  cost: { total: 22 },
  steps: [],
  tags: TAGS,
};
const FAILED = { id: 'wf_failed', status: 'failed', cost: { total: 33 }, steps: [], tags: TAGS };
const CANCELED = {
  id: 'wf_canceled',
  status: 'canceled',
  cost: { total: 44 },
  steps: [],
  tags: TAGS,
};

/** The `query` argument of the Nth `getWorkflow` call (undefined if none). */
function queryArg(n = 0): { wait?: number; until?: string } | undefined {
  return (
    mockGetWorkflow.mock.calls[n]?.[0] as { query?: { wait?: number; until?: string } } | undefined
  )?.query;
}

function validClaims() {
  return {
    iss: 'civitai',
    aud: 'civitai-app-block',
    sub: 'user:42',
    iat: 0,
    exp: 0,
    jti: 'jti_test',
    blockId: 'pixel-poet',
    appId: 'oac_01JQ8XG7YV2K4M6P8R0T2W4Y6B',
    appBlockId: 'apb_01JQ8XG7YV2K4M6P8R0T2W4Y6A',
    blockInstanceId: 'bki_01JQ8XG7YV2K4M6P8R0T2W4Y6C',
    ctx: { slotId: 'none', entityType: 'none' },
    scopes: ['ai:write:budgeted'],
    buzzBudget: 50,
    maxBrowsingLevel: sfwBrowsingLevelsFlag,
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

beforeEach(() => {
  for (const fn of [
    mockVerifyBlockToken,
    mockParseSubjectUserId,
    mockGetOrchestratorToken,
    mockGetWorkflow,
    mockCancelWorkflow,
    mockGetUserById,
    mockGetSessionUser,
    mockCheckBlockCatalogRateLimit,
    mockIsAppBlocksEnabled,
    mockIsAppBlocksAuthorEnabled,
    mockUpdateBlockWorkflowStatus,
    mockSettleCustomComfySpend,
  ]) {
    fn.mockReset();
  }
  mockIsAppBlocksEnabled.mockImplementation(async () => true);
  mockIsAppBlocksAuthorEnabled.mockImplementation(async () => true);
  mockGetUserById.mockResolvedValue({ id: 42, isModerator: true, tier: 'free' });
  mockGetSessionUser.mockResolvedValue({ id: 42, isModerator: true, tier: 'free' });
  mockParseSubjectUserId.mockImplementation((sub: string) => (sub === 'anon' ? null : 42));
  mockReleaseHoldSlot.mockReset().mockResolvedValue(undefined);
  mockAcquireHoldSlot.mockReset().mockResolvedValue(mockReleaseHoldSlot);
  mockGetOrchestratorToken.mockResolvedValue('orch_token');
  mockCheckBlockCatalogRateLimit.mockResolvedValue({ allowed: true });
  mockVerifyBlockToken.mockResolvedValue(validClaims());
  mockUpdateBlockWorkflowStatus.mockResolvedValue(undefined);
  mockSettleCustomComfySpend.mockResolvedValue(undefined);
  mockCancelWorkflow.mockResolvedValue(undefined);
});
// `authorizeBlockBridgeToken` resolves the backing app_blocks row on every bridge proc and
// refuses a missing or non-approved one. The shared db mock answers `null` by default, so
// without this every call here would 404 on a condition none of these tests is about.
beforeEach(() => {
  dbMock.dbRead.appBlock.findUnique.mockResolvedValue({ status: 'approved' });
});

describe('blocks.pollWorkflow — long poll wiring', () => {
  // A block token outlives a ban by up to its lifetime; the token mint refuses the account.
  it('a token whose account is banned gets no orchestrator read', async () => {
    mockGetOrchestratorToken.mockRejectedValue(new TRPCError({ code: 'FORBIDDEN' }));

    await expect(
      caller().pollWorkflow({ blockToken: 'tok', workflowId: 'wf_running', waitSeconds: 9 })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockGetWorkflow).not.toHaveBeenCalled();
  });

  it('BACK-COMPAT: without waitSeconds the orchestrator read carries NO query at all', async () => {
    mockGetWorkflow.mockResolvedValue(RUNNING);

    const result = await caller().pollWorkflow({ blockToken: 'tok', workflowId: 'wf_running' });

    // Not `{ wait: 0 }` — absent. Every already-deployed block sends exactly
    // this input, and its request must remain byte-identical.
    expect(queryArg()).toBeUndefined();
    expect(result.snapshot.status).toBe('processing');
  });

  // A held read asks to return on ANY change (`until=change`), not only on completion, so a
  // block sees queue position and progress move while it waits. The no-hold cases above and
  // below carry no query at all, `until` included.
  it('forwards waitSeconds to the orchestrator as ?wait=<seconds>&until=change', async () => {
    mockGetWorkflow.mockResolvedValue(SUCCEEDED);

    const result = await caller().pollWorkflow({
      blockToken: 'tok',
      workflowId: 'wf_succeeded',
      waitSeconds: 9,
    });

    expect(queryArg()).toEqual({ wait: 9, until: 'change' });
    expect(result.snapshot.status).toBe('succeeded');
  });

  it('CLAMPS an over-large waitSeconds rather than failing the poll', async () => {
    mockGetWorkflow.mockResolvedValue(SUCCEEDED);

    await caller().pollWorkflow({
      blockToken: 'tok',
      workflowId: 'wf_succeeded',
      waitSeconds: 60,
    });

    expect(queryArg()).toEqual({ wait: MAX_BLOCK_POLL_WAIT_SECONDS, until: 'change' });
  });

  it('drops waitSeconds: 0 back to a plain read', async () => {
    mockGetWorkflow.mockResolvedValue(RUNNING);

    await caller().pollWorkflow({
      blockToken: 'tok',
      workflowId: 'wf_running',
      waitSeconds: 0,
    });

    expect(queryArg()).toBeUndefined();
  });

  // The wire schema never refuses a waitSeconds: a refused poll reaches the block as a failed
  // generation. Every number goes to the resolver; anything else is no hold.
  it.each([
    [2.5, { wait: 2, until: 'change' }],
    [90, { wait: MAX_BLOCK_POLL_WAIT_SECONDS, until: 'change' }],
    [99_999, { wait: MAX_BLOCK_POLL_WAIT_SECONDS, until: 'change' }],
    [-3, undefined],
    [null, undefined],
    ['7', undefined],
    [Number.NaN, undefined],
    [Number.POSITIVE_INFINITY, undefined],
  ])('accepts waitSeconds %s and asks the orchestrator for %o', async (waitSeconds, query) => {
    mockGetWorkflow.mockResolvedValue(RUNNING);

    const result = await caller().pollWorkflow({
      blockToken: 'tok',
      workflowId: 'wf_running',
      waitSeconds: waitSeconds as number,
    });

    expect(mockGetWorkflow).toHaveBeenCalledTimes(1);
    expect(queryArg()).toEqual(query);
    expect(result.snapshot.status).toBe('processing');
  });

  describe('concurrent hold cap', () => {
    const held = { blockToken: 'tok', workflowId: 'wf_running', waitSeconds: 9 };

    it('takes a slot keyed on the install and the viewer, and holds', async () => {
      mockGetWorkflow.mockResolvedValue(RUNNING);
      await caller().pollWorkflow(held);
      expect(mockAcquireHoldSlot.mock.calls).toEqual([
        ['bki_01JQ8XG7YV2K4M6P8R0T2W4Y6C', 42, MAX_BLOCK_POLL_CONCURRENT_HOLDS],
      ]);
      expect(queryArg()).toEqual({ wait: 9, until: 'change' });
    });

    it('OVER THE CAP: answers the poll without a hold instead of refusing it', async () => {
      mockGetWorkflow.mockResolvedValue(RUNNING);
      mockAcquireHoldSlot.mockResolvedValue(null);

      const result = await caller().pollWorkflow(held);

      expect(mockGetWorkflow).toHaveBeenCalledTimes(1);
      expect(queryArg()).toBeUndefined();
      expect(result.snapshot.status).toBe('processing');
    });

    it('releases the slot once, after the read, when the read succeeds', async () => {
      const order: string[] = [];
      mockGetWorkflow.mockImplementation(async () => {
        order.push('read');
        return RUNNING;
      });
      mockReleaseHoldSlot.mockImplementation(async () => {
        order.push('release');
      });
      await caller().pollWorkflow(held);
      expect(order).toEqual(['read', 'release']);
    });

    it('releases the slot when the read throws', async () => {
      mockGetWorkflow.mockRejectedValue(new Error('orchestrator down'));
      await expect(caller().pollWorkflow(held)).rejects.toThrow();
      expect(mockReleaseHoldSlot).toHaveBeenCalledTimes(1);
    });

    it('takes no slot for a poll without a hold', async () => {
      mockGetWorkflow.mockResolvedValue(RUNNING);
      await caller().pollWorkflow({ ...held, waitSeconds: 0 });
      await caller().pollWorkflow({ blockToken: 'tok', workflowId: 'wf_running' });
      expect(mockAcquireHoldSlot).not.toHaveBeenCalled();
    });
  });

  it('COMPLETES INSIDE THE HOLD: terminal snapshot + terminal side effects fire', async () => {
    mockGetWorkflow.mockResolvedValue(SUCCEEDED);

    const result = await caller().pollWorkflow({
      blockToken: 'tok',
      workflowId: 'wf_succeeded',
      waitSeconds: 12,
    });

    expect(result.snapshot.status).toBe('succeeded');
    expect(result.snapshot.cost).toEqual({ total: 22 });
    expect(mockUpdateBlockWorkflowStatus).toHaveBeenCalledWith({
      workflowId: 'wf_succeeded',
      status: 'succeeded',
    });
    expect(mockSettleCustomComfySpend).toHaveBeenCalledWith({
      workflowId: 'wf_succeeded',
      actualCost: 22,
    });
  });

  it('🔴 HOLD ELAPSED (202): a still-running workflow is a NORMAL non-terminal reply', async () => {
    // The generated client surfaces a 202 as an ordinary `data` result carrying
    // the still-running workflow, so it reaches the block as a non-terminal
    // snapshot to re-arm on — NOT as an error, and NOT as a terminal status.
    mockGetWorkflow.mockResolvedValue(RUNNING);

    const result = await caller().pollWorkflow({
      blockToken: 'tok',
      workflowId: 'wf_running',
      waitSeconds: MAX_BLOCK_POLL_WAIT_SECONDS,
    });

    expect(result.snapshot.status).toBe('processing');
    expect(result.snapshot.cost).toEqual({ total: 11 });
    // 🔴 The terminal side effects must NOT fire on a 202. Mirroring a
    // still-running workflow into the durable read-model as finished, or
    // settling its post-paid spend, would be a real defect — and the hold
    // makes this branch far more frequently reached than a 2s timer poll did.
    expect(mockUpdateBlockWorkflowStatus).not.toHaveBeenCalled();
    expect(mockSettleCustomComfySpend).not.toHaveBeenCalled();
  });

  it('RE-ARM: a second poll after a 202 returns the later, terminal snapshot', async () => {
    mockGetWorkflow.mockResolvedValueOnce(RUNNING).mockResolvedValueOnce(SUCCEEDED);

    const first = await caller().pollWorkflow({
      blockToken: 'tok',
      workflowId: 'wf_x',
      waitSeconds: 5,
    });
    const second = await caller().pollWorkflow({
      blockToken: 'tok',
      workflowId: 'wf_x',
      waitSeconds: 5,
    });

    // Distinct costs: a poll that replayed the first read would report 11 twice.
    expect(first.snapshot.cost).toEqual({ total: 11 });
    expect(second.snapshot.cost).toEqual({ total: 22 });
    expect(second.snapshot.status).toBe('succeeded');
    expect(queryArg(0)).toEqual({ wait: 5, until: 'change' });
    expect(queryArg(1)).toEqual({ wait: 5, until: 'change' });
  });

  it('TERMINAL FAILURE under a hold is returned as a snapshot, not thrown', async () => {
    mockGetWorkflow.mockResolvedValue(FAILED);

    const result = await caller().pollWorkflow({
      blockToken: 'tok',
      workflowId: 'wf_failed',
      waitSeconds: 8,
    });

    expect(result.snapshot.status).toBe('failed');
    expect(result.snapshot.cost).toEqual({ total: 33 });
    expect(mockUpdateBlockWorkflowStatus).toHaveBeenCalledWith({
      workflowId: 'wf_failed',
      status: 'failed',
    });
  });

  it('CANCELLATION: a canceled workflow polled under a hold returns terminal at once', async () => {
    mockGetWorkflow.mockResolvedValue(CANCELED);

    const result = await caller().pollWorkflow({
      blockToken: 'tok',
      workflowId: 'wf_canceled',
      waitSeconds: MAX_BLOCK_POLL_WAIT_SECONDS,
    });

    expect(result.snapshot.status).toBe('canceled');
    expect(mockUpdateBlockWorkflowStatus).toHaveBeenCalledWith({
      workflowId: 'wf_canceled',
      status: 'canceled',
    });
  });

  it('blocks.cancelWorkflow is UNCHANGED — it never asks for a hold', async () => {
    // A cancel has nothing to wait for: the read after it is a confirmation,
    // and holding it open would just delay the reply by up to 15s.
    mockGetWorkflow.mockResolvedValue(CANCELED);

    const result = await caller().cancelWorkflow({
      blockToken: 'tok',
      workflowId: 'wf_canceled',
    });

    expect(mockCancelWorkflow).toHaveBeenCalled();
    expect(queryArg()).toBeUndefined();
    expect(result.snapshot.status).toBe('canceled');
  });
});

describe('blocks.pollWorkflow — queue position, ETA and progress reach the block', () => {
  // The procedure's return type also covers the rate-limited placeholder, which has no `eta`.
  const etaOf = (snapshot: object) => (snapshot as { eta?: unknown }).eta;

  // Pairwise-distinct values: 5 ahead, two different timestamps, and a rate that is neither
  // 0 nor 1, so a stub that returned a constant or swapped start/complete cannot pass.
  const QUEUED = {
    id: 'wf_queued',
    status: 'scheduled',
    cost: { total: 55 },
    tags: TAGS,
    steps: [
      {
        $type: 'imageGen',
        name: 'gen',
        status: 'scheduled',
        queuePosition: {
          support: 'available',
          precedingJobs: 5,
          estimatedStartAt: '2026-11-14T09:30:05Z',
          estimatedCompleteAt: '2026-11-14T09:31:40Z',
        },
      },
    ],
  };
  const GENERATING = {
    id: 'wf_generating',
    status: 'processing',
    cost: { total: 66 },
    tags: TAGS,
    steps: [
      {
        $type: 'videoGen',
        name: 'clip',
        status: 'processing',
        startedAt: '2026-11-14T09:32:17Z',
        estimatedProgressRate: 0.37,
      },
    ],
  };

  it('a held poll of a queued workflow carries the queue ETA', async () => {
    mockGetWorkflow.mockResolvedValue(QUEUED);

    const result = await caller().pollWorkflow({
      blockToken: 'tok',
      workflowId: 'wf_queued',
      waitSeconds: 10,
    });

    expect(queryArg()).toEqual({ wait: 10, until: 'change' });
    expect(etaOf(result.snapshot)).toEqual({
      stepName: 'gen',
      queuedAhead: 5,
      startsAt: '2026-11-14T09:30:05Z',
      completesAt: '2026-11-14T09:31:40Z',
      progress: null,
      support: 'available',
    });
  });

  it('a plain poll of a generating workflow carries its progress, and asks for no hold', async () => {
    mockGetWorkflow.mockResolvedValue(GENERATING);

    const result = await caller().pollWorkflow({ blockToken: 'tok', workflowId: 'wf_generating' });

    expect(queryArg()).toBeUndefined();
    expect(etaOf(result.snapshot)).toEqual({
      stepName: 'clip',
      queuedAhead: null,
      startsAt: null,
      completesAt: null,
      progress: 0.37,
      support: null,
    });
  });

  it('a terminal workflow carries no ETA', async () => {
    mockGetWorkflow.mockResolvedValue(SUCCEEDED);

    const result = await caller().pollWorkflow({
      blockToken: 'tok',
      workflowId: 'wf_succeeded',
      waitSeconds: 4,
    });

    expect(result.snapshot.status).toBe('succeeded');
    expect(etaOf(result.snapshot) ?? null).toBeNull();
  });
});
