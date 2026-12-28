import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TRPCError } from '@trpc/server';
import { Prisma } from '@prisma/client';
import type * as FeatureFlagsService from '~/server/services/feature-flags.service';

/**
 * The approve MUTATION refuses while the app has an open review hold. Drives the real
 * `blocksRouter` and the real `approveRequest` + holds service; only the database, Forgejo and
 * env are faked. The refusal lands before any Forgejo write.
 */

const { mockIsAppBlocksEnabled, mockAgenticReviewEnabled, forgejo } = vi.hoisted(() => ({
  mockIsAppBlocksEnabled: vi.fn(),
  mockAgenticReviewEnabled: vi.fn(),
  forgejo: {
    commitFiles: vi.fn(),
    createRepoFromTemplate: vi.fn(),
    ensurePushWebhook: vi.fn(),
  },
}));

vi.mock('~/server/services/app-blocks-flag', () => ({
  isAppBlocksEnabled: mockIsAppBlocksEnabled,
  isAppBlocksAuthorEnabled: vi.fn(async () => true),
  isAppBlocksAgenticReviewEnabled: mockAgenticReviewEnabled,
}));
vi.mock('~/server/services/feature-flags.service', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsService>()),
  getFeatureFlags: () => ({ appBlocks: true, appBlocksAuthor: true, appBlocksPages: false }),
}));
vi.mock('~/server/middleware/block-scope.middleware', () => ({
  verifyBlockToken: vi.fn(),
  parseSubjectUserId: vi.fn(),
}));
vi.mock('~/server/orchestrator/get-orchestrator-token', () => ({ getOrchestratorToken: vi.fn() }));
vi.mock('~/server/services/orchestrator/orchestration-new.service', () => ({
  buildGenerationContext: vi.fn(),
  createWorkflowStepsFromGraphInput: vi.fn(),
}));
vi.mock('~/server/services/orchestrator/workflows', () => ({
  submitWorkflow: vi.fn(),
  getWorkflow: vi.fn(),
  cancelWorkflow: vi.fn(),
}));
vi.mock('~/server/services/orchestrator/promptAuditing', () => ({ auditPromptServer: vi.fn() }));
vi.mock('~/server/services/user.service', () => ({ getUserById: vi.fn() }));
vi.mock('~/server/rewards/active/dailyBoost.reward', () => ({
  dailyBoostReward: { apply: vi.fn(), getUserRewardDetails: vi.fn() },
}));
vi.mock('~/server/services/buzz.service', () => ({ getUserBuzzAccounts: vi.fn() }));
vi.mock('~/server/services/block-registry.service', () => ({
  BlockRegistry: {
    listForModel: vi.fn(),
    listAvailable: vi.fn(),
    installOnModel: vi.fn(),
    updateSettings: vi.fn(),
    toggleEnabled: vi.fn(),
    uninstallFromModel: vi.fn(),
    resolveBlockInstance: vi.fn(),
  },
}));
vi.mock('~/server/middleware.trpc', async () => {
  const { middleware } = await import('~/server/trpc');
  return { rateLimit: () => middleware(async ({ next }) => next()) };
});

vi.mock('~/server/services/blocks/forgejo.service', () => forgejo);

import { blocksRouter } from '../blocks.router';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { VERIFIED_REVIEW_BUILD } from '~/server/services/blocks/__tests__/review-build-gate.fixture';
import { setEnv } from '~/__tests__/mocks/env.mock';

function fakeCtx(user: unknown) {
  return {
    acceptableOrigin: true,
    user,
    apiKeyId: null,
    tokenScope: TokenScope.Full,
    req: { headers: {} } as never,
    res: { setHeader: () => undefined } as never,
    cache: { edgeTTL: 0 },
    features: { appBlocks: true, appBlocksAuthor: true } as never,
    track: undefined,
  };
}

const mod = { id: 1, isModerator: true, tier: 'free', username: 'mod', onboarding: 0x1f };
const dev = { id: 2, isModerator: false, tier: 'free', username: 'dev', onboarding: 0x1f };

const openHold = {
  id: 7,
  slug: 'app-a',
  publishRequestId: 'pubreq_1',
  requestKind: 'onsite',
  placedByUserId: 1,
  placedByUsername: 'mod',
  placedByLabel: 'code-check',
  reason: 'security check still running',
  createdAt: new Date(),
  clearedAt: null,
  clearedByUserId: null,
  clearedKind: null,
  clearedReason: null,
};

function holdsTable(rows: unknown[]) {
  dbMock.dbWrite.$queryRaw.mockImplementation(((
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) =>
    Promise.resolve(
      Prisma.sql(strings, ...values).text.includes('app_publish_request_holds') ? rows : []
    )) as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  setEnv({
    FORGEJO_BASE_URL: 'https://git.example',
    FORGEJO_ADMIN_TOKEN: 't',
    FORGEJO_WEBHOOK_SECRET: 's',
  });
  mockIsAppBlocksEnabled.mockResolvedValue(true);
  mockAgenticReviewEnabled.mockResolvedValue(false);
  dbMock.dbRead.appBlockPublishRequest.findUnique.mockResolvedValue({
    id: 'pubreq_1',
    status: 'pending',
    slug: 'app-a',
    version: '1.0.0',
    manifest: {},
    bundleKey: 'k',
    forgejoCommitSha: null,
    submittedByUserId: 2,
    appBlockId: null,
    deployState: null,
    // The build gate: its review build passed, so the holds are what these cases exercise.
    ...VERIFIED_REVIEW_BUILD,
  } as never);
});

// THE BUILD GATE at the router: the moderator's approve (the review page, Approve & next and any
// API caller all send this procedure) refuses a version whose review build has not passed, with
// the same PRECONDITION_FAILED a hold gets, and before anything is written.
describe('blocks.approveRequest: the build gate', () => {
  it.each([
    ['still being checked', 'preview-building', null, /build check is still running/],
    ['awaiting a build', null, null, /has not been built/],
    [
      "the app's own build failed",
      'preview-build-failed',
      '{"buildFailure":{"cause":"app"}}',
      /build failed because of a problem in the app/,
    ],
    [
      'a failure from before build checks',
      'preview-failed',
      '{"error":"review build failed"}',
      /could not be checked/,
    ],
  ])(
    '%s: refused with PRECONDITION_FAILED, before any write',
    async (_label, deployState, deployDetail, message) => {
      holdsTable([]);
      dbMock.dbRead.appBlockPublishRequest.findUnique.mockResolvedValue({
        id: 'pubreq_1',
        status: 'pending',
        slug: 'app-a',
        version: '1.0.0',
        manifest: {},
        bundleKey: 'k',
        forgejoCommitSha: null,
        submittedByUserId: 2,
        appBlockId: null,
        deployState,
        deployDetail,
      } as never);
      const caller = blocksRouter.createCaller(fakeCtx(mod) as never);
      const err = await caller.approveRequest({ publishRequestId: 'pubreq_1' }).catch((e) => e);
      expect(err).toBeInstanceOf(TRPCError);
      expect(err.code).toBe('PRECONDITION_FAILED');
      expect(err.message).toMatch(message);
      expect(forgejo.commitFiles).not.toHaveBeenCalled();
      expect(forgejo.createRepoFromTemplate).not.toHaveBeenCalled();
      expect(dbMock.dbWrite.appBlockPublishRequest.update).not.toHaveBeenCalled();
      expect(dbMock.dbWrite.appBlockPublishRequest.updateMany).not.toHaveBeenCalled();
      expect(dbMock.dbWrite.oauthClient.create).not.toHaveBeenCalled();
      // Refused before the review-holds read the CONTROL below observes.
      expect(dbMock.dbWrite.$queryRaw).not.toHaveBeenCalled();
    }
  );

  it('CONTROL: a passed build (a live preview) gets past the gate', async () => {
    holdsTable([]);
    dbMock.dbRead.appBlockPublishRequest.findUnique.mockResolvedValue({
      id: 'pubreq_1',
      status: 'pending',
      slug: 'app-a',
      version: '1.0.0',
      manifest: {},
      bundleKey: 'k',
      forgejoCommitSha: null,
      submittedByUserId: 2,
      appBlockId: null,
      deployState: 'preview-live',
      deployDetail: null,
    } as never);
    const caller = blocksRouter.createCaller(fakeCtx(mod) as never);
    const err = await caller.approveRequest({ publishRequestId: 'pubreq_1' }).catch((e) => e);
    // POSITIVE: it got past the gate — the review-holds read, which approveRequest makes only
    // after the build gate, ran. (It fails later on this fixture's minimal request.)
    expect(
      dbMock.dbWrite.$queryRaw.mock.calls.some((c: unknown[]) =>
        Prisma.sql(c[0] as TemplateStringsArray, ...c.slice(1)).text.includes(
          'app_publish_request_holds'
        )
      )
    ).toBe(true);
    expect(err?.code).not.toBe('PRECONDITION_FAILED');
    expect(String(err?.message)).not.toMatch(/build check|has not been built|could not be checked/);
  });
});

describe('blocks.approveRequest with an open review hold', () => {
  it('refuses with PRECONDITION_FAILED naming the hold, before any Forgejo write', async () => {
    holdsTable([openHold]);
    const caller = blocksRouter.createCaller(fakeCtx(mod) as never);
    const err = await caller.approveRequest({ publishRequestId: 'pubreq_1' }).catch((e) => e);
    expect(err).toBeInstanceOf(TRPCError);
    expect(err.code).toBe('PRECONDITION_FAILED');
    expect(err.message).toContain('code-check (mod): security check still running');
    expect(forgejo.commitFiles).not.toHaveBeenCalled();
    expect(forgejo.createRepoFromTemplate).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.appBlockPublishRequest.update).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.appBlockPublishRequest.updateMany).not.toHaveBeenCalled();
  });

  it('🔴 an override naming the shown holds passes the router to the service and gets past the hold check', async () => {
    holdsTable([openHold]);
    const caller = blocksRouter.createCaller(fakeCtx(mod) as never);
    const err = await caller
      .approveRequest({
        publishRequestId: 'pubreq_1',
        holdOverrideReason: 'checked by hand, a false alarm',
        holdOverrideIds: [7],
      })
      .catch((e) => e);
    // It fails later on this fixture's minimal request; what matters is that holds did not stop it.
    expect(err?.code).not.toBe('PRECONDITION_FAILED');
    expect(String(err?.message)).not.toMatch(/review hold/);
    // The hold check did run (and read the hold) before letting it through.
    expect(
      dbMock.dbWrite.$queryRaw.mock.calls.some((c: unknown[]) =>
        Prisma.sql(c[0] as TemplateStringsArray, ...c.slice(1)).text.includes(
          'app_publish_request_holds'
        )
      )
    ).toBe(true);
  });

  it('refuses a too-short override reason at the input', async () => {
    holdsTable([openHold]);
    const caller = blocksRouter.createCaller(fakeCtx(mod) as never);
    await expect(
      caller.approveRequest({ publishRequestId: 'pubreq_1', holdOverrideReason: 'ok.' })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(forgejo.commitFiles).not.toHaveBeenCalled();
  });
});

// The router reads the lane flag with the session user (a read without it returns the base value,
// off); the service cannot. Gate: docs/features/app-blocks.md, "Agentic-review gate".
describe('blocks.approveRequest and the agentic review', () => {
  // This fixture's owner has not accepted the developer terms, a check that runs after the gate:
  // reaching it shows the gate let the approve through.
  const PAST_THE_GATE = {
    code: 'BAD_REQUEST',
    message: expect.stringContaining('App Developer Terms'),
  };

  function reportsTable(newest: string | null) {
    dbMock.dbWrite.$queryRaw.mockImplementation(((
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) => {
      const sql = Prisma.sql(strings, ...values).text;
      if (sql.includes('app_review_agent_reports'))
        return Promise.resolve(newest == null ? [] : [{ status: newest }]);
      if (sql.includes('information_schema.columns')) return Promise.resolve([{ present: true }]);
      return Promise.resolve([]);
    }) as never);
  }

  it('🔴 lane on for the moderator, failed review, no reason: PRECONDITION_FAILED before any write', async () => {
    mockAgenticReviewEnabled.mockResolvedValue(true);
    reportsTable('failed');
    const caller = blocksRouter.createCaller(fakeCtx(mod) as never);
    const err = await caller.approveRequest({ publishRequestId: 'pubreq_1' }).catch((e) => e);
    expect(err?.code).toBe('PRECONDITION_FAILED');
    expect(err?.message).toContain('did not complete');
    expect(mockAgenticReviewEnabled).toHaveBeenCalledWith({
      user: expect.objectContaining({ id: 1 }),
    });
    expect(forgejo.commitFiles).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.appBlockPublishRequest.updateMany).not.toHaveBeenCalled();
  });

  it('lane on, failed review, with a reason: gets past the agentic gate', async () => {
    mockAgenticReviewEnabled.mockResolvedValue(true);
    reportsTable('failed');
    const caller = blocksRouter.createCaller(fakeCtx(mod) as never);
    const err = await caller
      .approveRequest({
        publishRequestId: 'pubreq_1',
        agentReviewOverrideReason: 'reviewed by hand; the agent hit a provider outage',
      })
      .catch((e) => e);
    expect(err).toMatchObject(PAST_THE_GATE);
  });

  it('lane off: a failed review does not gate the approve', async () => {
    reportsTable('failed');
    const caller = blocksRouter.createCaller(fakeCtx(mod) as never);
    const err = await caller.approveRequest({ publishRequestId: 'pubreq_1' }).catch((e) => e);
    expect(err).toMatchObject(PAST_THE_GATE);
  });
});

describe('hold procedures are moderator-only', () => {
  it.each([
    [
      'placePublishRequestHold',
      {
        publishRequestId: 'pubreq_1',
        kind: 'onsite',
        reason: 'security check still running',
        label: 'x',
      },
    ],
    ['clearPublishRequestHold', { holdId: 7, reason: 'the check is finished now' }],
    ['listPublishRequestHolds', { slugs: ['app-a'] }],
  ] as const)('%s refuses a non-moderator and never touches the table', async (proc, input) => {
    holdsTable([openHold]);
    const caller = blocksRouter.createCaller(fakeCtx(dev) as never);
    await expect((caller as any)[proc](input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(dbMock.dbWrite.$queryRaw).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
  });
});
