import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Publishing an app's outputs to its shared grid WITHOUT the host's confirm, on the viewer's
 * standing opt-in (`blocks.publishGenerationOutputsStanding`), and the opt-in write that rides on
 * a confirmed publish (`rememberConsent`).
 *
 * The bounds pinned here: the opt-in is keyed on (token subject, token app block) and the app's
 * current version; the flag, the session and the burst bucket each refuse; the standing path runs
 * the SAME body as the confirmed one (so guard (a), guard (b) and the per-output refusals apply to
 * both, `describe.each` below); and a publish without asking is recorded BEFORE anything is minted,
 * so a failed record means no publish.
 */

const {
  mockVerifyBlockToken,
  mockParseSubjectUserId,
  mockGetOrchestratorToken,
  mockGetWorkflow,
  mockGetUserById,
  mockGetSessionUser,
  mockCheckBlockPublishRateLimit,
  mockIsAppBlocksEnabled,
  mockIsStandingFlagOn,
  mockBlockWorkflowOwnedByAppUser,
  mockPersistBlockWorkflowOutputImage,
  mockClaimStandingPublishSlot,
  mockReadVersionKey,
  mockReadPublishStanding,
  mockOptInPublishStanding,
  mockRecordPublishStandingChange,
  mockRecordScopeInvocation,
  mockClaimStandingPublishImages,
  mockOptOutPublishStanding,
  mockListPublishStanding,
} = vi.hoisted(() => ({
  mockVerifyBlockToken: vi.fn(),
  mockParseSubjectUserId: vi.fn(),
  mockGetOrchestratorToken: vi.fn(),
  mockGetWorkflow: vi.fn(),
  mockGetUserById: vi.fn(),
  mockGetSessionUser: vi.fn(),
  mockCheckBlockPublishRateLimit: vi.fn(),
  mockIsAppBlocksEnabled: vi.fn(),
  mockIsStandingFlagOn: vi.fn(),
  mockBlockWorkflowOwnedByAppUser: vi.fn(),
  mockPersistBlockWorkflowOutputImage: vi.fn(),
  mockClaimStandingPublishSlot: vi.fn(),
  mockReadVersionKey: vi.fn(),
  mockReadPublishStanding: vi.fn(),
  mockOptInPublishStanding: vi.fn(),
  mockRecordPublishStandingChange: vi.fn(),
  mockRecordScopeInvocation: vi.fn(),
  mockClaimStandingPublishImages: vi.fn(),
  mockOptOutPublishStanding: vi.fn(),
  mockListPublishStanding: vi.fn(),
}));

vi.mock('~/server/middleware/block-scope.middleware', () => ({
  verifyBlockToken: mockVerifyBlockToken,
  parseSubjectUserId: (...args: unknown[]) => mockParseSubjectUserId(...args),
}));
vi.mock('~/server/orchestrator/get-orchestrator-token', () => ({
  getOrchestratorToken: mockGetOrchestratorToken,
}));
vi.mock('~/server/services/orchestrator/workflows', () => ({
  queryWorkflows: vi.fn(),
  getWorkflow: mockGetWorkflow,
  cancelWorkflow: vi.fn(),
  submitWorkflow: vi.fn(),
}));
vi.mock('~/server/services/blocks/block-workflows.service', () => ({
  blockWorkflowOwnedByAppUser: (...a: unknown[]) => mockBlockWorkflowOwnedByAppUser(...(a as [])),
  upsertBlockWorkflowOnSubmit: vi.fn(async () => undefined),
  updateBlockWorkflowStatus: vi.fn(async () => undefined),
  listMyBlockWorkflows: vi.fn(async () => ({ items: [], nextCursor: null })),
}));
vi.mock('~/server/services/blocks/block-image-upload.service', () => ({
  persistBlockWorkflowOutputImage: (...a: unknown[]) =>
    mockPersistBlockWorkflowOutputImage(...(a as [])),
}));
// The audit writer runs for real (its rows land on the db mock); the spy only observes calls.
vi.mock('~/server/services/blocks/user-app-surface.service', async (importOriginal) => {
  const actual = await importOriginal<Record<string, (...a: unknown[]) => unknown>>();
  mockRecordScopeInvocation.mockImplementation(actual.recordScopeInvocation);
  return {
    ...actual,
    recordScopeInvocation: (...a: unknown[]) => mockRecordScopeInvocation(...(a as [])),
  };
});
vi.mock('~/server/services/blocks/scope-grant.service', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    readAppPublishStandingVersionKey: (...a: unknown[]) => mockReadVersionKey(...(a as [])),
    readPublishStanding: (...a: unknown[]) => mockReadPublishStanding(...(a as [])),
    optInPublishStanding: (...a: unknown[]) => mockOptInPublishStanding(...(a as [])),
    recordPublishStandingChange: (...a: unknown[]) => mockRecordPublishStandingChange(...(a as [])),
    optOutPublishStanding: (...a: unknown[]) => mockOptOutPublishStanding(...(a as [])),
    listPublishStandingAppBlockIds: (...a: unknown[]) => mockListPublishStanding(...(a as [])),
  };
});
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
  isAppBlocksAuthorEnabled: async () => true,
  isAppPublishStandingConsentEnabled: (...a: unknown[]) => mockIsStandingFlagOn(...(a as [])),
}));
vi.mock('~/server/utils/block-catalog-rate-limit', () => ({
  checkBlockCatalogRateLimit: async () => ({ allowed: true }),
  checkBlockPublishRateLimit: (...a: unknown[]) => mockCheckBlockPublishRateLimit(...(a as [])),
  checkBlockPollRateLimit: async () => ({ allowed: true }),
  claimBlockStandingPublishSlot: (...a: unknown[]) => mockClaimStandingPublishSlot(...(a as [])),
  claimBlockStandingPublishImages: (...a: unknown[]) =>
    mockClaimStandingPublishImages(...(a as [])),
  BLOCK_STANDING_CONSENT_RATE_LIMIT_WINDOW_SECONDS: 60,
}));
vi.mock('~/server/middleware.trpc', async () => {
  const { middleware } = await import('~/server/trpc');
  return { rateLimit: () => middleware(({ next }) => next()) };
});

import { blocksRouter } from '../blocks.router';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { sfwBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { resetEnv, setEnv } from '~/__tests__/mocks/env.mock';

redisMock.redis.set.mockImplementation(async () => undefined);
redisMock.redis.incr.mockImplementation(async () => 1);
redisMock.redis.expire.mockImplementation(async () => true);
redisMock.redis.ttl.mockImplementation(async () => -1);
// The workflows each token submitted, at the Redis boundary (key `…:<jti>`).
const mountSets = new Map<string, Set<string>>();
redisMock.redis.smIsMember.mockImplementation((async (key: string, ids: string[]) =>
  ids.map((id) => mountSets.get(key)?.has(id) ?? false)) as never);
const mountKey = (jti: string) => `blocks:standing-mount-workflows:${jti}`;

const VIEWER = 42;
const APP_ID = 'oac_01JQ8XG7YV2K4M6P8R0T2W4Y6B';
const OTHER_APP_ID = 'oac_01JQ8XG7YV2K4M6P8R0T2W4Y6Z';
const APP_BLOCK_ID = 'apb_01JQ8XG7YV2K4M6P8R0T2W4Y6A';
const OWN_ID = `${VIEWER}-20260915120000000`;
const VERSION_KEY = 'sha:abc|ai:write:budgeted';

function claims(over: Record<string, unknown> = {}) {
  return {
    iss: 'civitai',
    aud: 'civitai-app-block',
    sub: `user:${VIEWER}`,
    iat: 0,
    exp: 0,
    jti: 'jti_test',
    blockId: 'grid',
    appId: APP_ID,
    appBlockId: APP_BLOCK_ID,
    blockInstanceId: 'bki_01JQ8XG7YV2K4M6P8R0T2W4Y6C',
    ctx: { slotId: 'none', entityType: 'none' },
    scopes: ['ai:write:budgeted'],
    buzzBudget: 50,
    maxBrowsingLevel: sfwBrowsingLevelsFlag,
    runningVersionSha: 'abc',
    ...over,
  };
}

function publishableWorkflow(over: Record<string, unknown> = {}) {
  return {
    id: OWN_ID,
    status: 'succeeded',
    createdAt: '2026-09-15T12:00:00.000Z',
    cost: { total: 89 },
    tags: ['civitai', 'app-block', `app-block:${APP_ID}`],
    steps: [
      {
        $type: 'customComfy',
        output: {
          blobs: [
            { url: 'https://blobs.example.test/a.png', available: true, nsfwLevel: 'pg' },
            { url: 'https://blobs.example.test/b.png', available: true, nsfwLevel: 'pg' },
          ],
        },
      },
    ],
    ...over,
  };
}

function ctx(impersonatedBy: number | null = null) {
  return {
    acceptableOrigin: true,
    user: { id: VIEWER },
    impersonatedBy,
    apiKeyId: null,
    tokenScope: TokenScope.Full,
    req: { headers: {} } as never,
    res: { setHeader: () => undefined } as never,
    cache: { edgeTTL: 0 },
    features: { canViewNsfw: false } as never,
    track: undefined,
  };
}
const caller = (impersonatedBy: number | null = null) =>
  blocksRouter.createCaller(ctx(impersonatedBy) as never);

const standing = (impersonatedBy: number | null = null) =>
  caller(impersonatedBy).publishGenerationOutputsStanding({
    blockToken: 'tok',
    workflowId: OWN_ID,
  });

let auditId = 5000n;
beforeEach(() => {
  vi.clearAllMocks();
  resetEnv();
  setEnv({ ORCHESTRATOR_MODE: 'prod' });
  mockIsAppBlocksEnabled.mockResolvedValue(true);
  mockIsStandingFlagOn.mockResolvedValue(true);
  mockGetUserById.mockResolvedValue({ id: VIEWER, isModerator: false, tier: 'free' });
  mockGetSessionUser.mockResolvedValue({ id: VIEWER, isModerator: false, tier: 'free' });
  mockParseSubjectUserId.mockImplementation(() => VIEWER);
  mockGetOrchestratorToken.mockResolvedValue('orch_token');
  mockCheckBlockPublishRateLimit.mockResolvedValue({ allowed: true });
  mockVerifyBlockToken.mockResolvedValue(claims());
  mockBlockWorkflowOwnedByAppUser.mockResolvedValue(true);
  mockGetWorkflow.mockResolvedValue(publishableWorkflow());
  let nextImageId = 901;
  mockPersistBlockWorkflowOutputImage.mockImplementation(async () => ({
    imageId: nextImageId++,
  }));
  mockClaimStandingPublishSlot.mockResolvedValue(true);
  mockReadVersionKey.mockResolvedValue(VERSION_KEY);
  mockReadPublishStanding.mockResolvedValue(true);
  mockOptInPublishStanding.mockResolvedValue(true);
  mockRecordPublishStandingChange.mockResolvedValue(undefined);
  mockClaimStandingPublishImages.mockResolvedValue(true);
  // By default this page load submitted the workflow it publishes.
  mountSets.clear();
  mountSets.set(mountKey('jti_test'), new Set([OWN_ID]));
  mockOptOutPublishStanding.mockResolvedValue(true);
  mockListPublishStanding.mockResolvedValue([APP_BLOCK_ID]);
  dbMock.dbRead.appBlock.findUnique.mockResolvedValue({ status: 'approved' });
  dbMock.dbWrite.blockScopeInvocation.create.mockImplementation(async () => ({ id: auditId++ }));
  dbMock.dbWrite.blockScopeInvocation.update.mockResolvedValue({ id: 0n } as never);
});

afterEach(() => {
  resetEnv();
});

describe('blocks.publishGenerationOutputsStanding — the opt-in', () => {
  it('publishes without asking when the viewer opted in on this app and version', async () => {
    await expect(standing()).resolves.toEqual({ imageIds: [901, 902] });
    // Keyed on the TOKEN's subject, app block and the version its page loaded.
    expect(mockReadVersionKey).toHaveBeenCalledWith(APP_BLOCK_ID, { runningSha: 'abc' });
    expect(mockReadPublishStanding).toHaveBeenCalledWith(VIEWER, APP_BLOCK_ID, VERSION_KEY);
    expect(mockReadPublishStanding).toHaveBeenCalledTimes(1);
    expect(mockClaimStandingPublishSlot).toHaveBeenCalledWith(VIEWER, APP_BLOCK_ID);
  });

  it('refuses, and publishes nothing, when the viewer has not opted in (or not on this version)', async () => {
    mockReadPublishStanding.mockResolvedValue(false);
    await expect(standing()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: "you have not chosen to publish this app's outputs without asking",
    });
    expect(mockPersistBlockWorkflowOutputImage).not.toHaveBeenCalled();
    expect(mockClaimStandingPublishSlot).not.toHaveBeenCalled();
  });

  it('refuses when the app has no row to key the opt-in on', async () => {
    mockReadVersionKey.mockResolvedValue(null);
    await expect(standing()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockReadPublishStanding).not.toHaveBeenCalled();
    expect(mockPersistBlockWorkflowOutputImage).not.toHaveBeenCalled();
  });

  it('refuses a token minted for a page on an older version, which still publishes with a confirm', async () => {
    // The key read's own contract: with a running sha, null unless it is the current one.
    mockReadVersionKey.mockImplementation(
      async (_id: string, opts?: { runningSha: string | null }) =>
        opts === undefined || opts.runningSha === 'abc' ? VERSION_KEY : null
    );
    mockVerifyBlockToken.mockResolvedValue(claims({ runningVersionSha: 'old' }));
    await expect(standing()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: "you have not chosen to publish this app's outputs without asking",
    });
    expect(mockPersistBlockWorkflowOutputImage).not.toHaveBeenCalled();
    await expect(
      caller().publishGenerationOutputs({ blockToken: 'tok', workflowId: OWN_ID })
    ).resolves.toEqual({ imageIds: [901, 902] });
  });

  it('refuses a token that names no running version, without reading the opt-in', async () => {
    const { runningVersionSha: _omit, ...unversioned } = claims();
    mockVerifyBlockToken.mockResolvedValue(unversioned);
    await expect(standing()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockReadVersionKey).not.toHaveBeenCalled();
    expect(mockReadPublishStanding).not.toHaveBeenCalled();
    expect(mockPersistBlockWorkflowOutputImage).not.toHaveBeenCalled();
  });

  it('refuses with the flag off, before reading the opt-in', async () => {
    mockIsStandingFlagOn.mockResolvedValue(false);
    await expect(standing()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'publishing without asking is not enabled',
    });
    expect(mockReadPublishStanding).not.toHaveBeenCalled();
    expect(mockPersistBlockWorkflowOutputImage).not.toHaveBeenCalled();
  });

  it('refuses an impersonating session', async () => {
    await expect(standing(1)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'this session asks for each publish',
    });
    expect(mockPersistBlockWorkflowOutputImage).not.toHaveBeenCalled();
  });

  it.each([
    ['a development token', { dev: true }],
    ['a review token', { reviewRunForReal: true }],
    ['a private run', { privateRun: true }],
    ['a staff act-as token', { staffActAs: true }],
  ])('refuses %s', async (_label, over) => {
    mockVerifyBlockToken.mockResolvedValue(claims(over));
    await expect(standing()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'this session asks for each publish',
    });
    expect(mockPersistBlockWorkflowOutputImage).not.toHaveBeenCalled();
  });

  it('refuses an impersonated token at the spend gate, before the opt-in', async () => {
    mockVerifyBlockToken.mockResolvedValue(claims({ impersonatedBy: 7 }));
    await expect(standing()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'staff_act_as_cap: this session cannot spend on this app',
    });
    expect(mockReadPublishStanding).not.toHaveBeenCalled();
    expect(mockPersistBlockWorkflowOutputImage).not.toHaveBeenCalled();
  });

  it('charges the image cap with the outputs it is about to mint, and refuses past it', async () => {
    await standing();
    expect(mockClaimStandingPublishImages).toHaveBeenCalledWith(VIEWER, APP_BLOCK_ID, 2);
    mockClaimStandingPublishImages.mockResolvedValue(false);
    mockPersistBlockWorkflowOutputImage.mockClear();
    dbMock.dbWrite.blockScopeInvocation.create.mockClear();
    await expect(standing()).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    expect(mockPersistBlockWorkflowOutputImage).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.blockScopeInvocation.create).not.toHaveBeenCalled();
  });

  // 🔴 RED CONTROL for "only outputs this page submitted", held by the server.
  it('refuses an older workflow this page load did not submit, which still publishes with a confirm', async () => {
    mountSets.set(mountKey('jti_test'), new Set(['some-other-workflow']));
    await expect(standing()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'only outputs this page made can publish without asking',
    });
    expect(mockPersistBlockWorkflowOutputImage).not.toHaveBeenCalled();
    expect(mockClaimStandingPublishSlot).not.toHaveBeenCalled();
    await expect(
      caller().publishGenerationOutputs({ blockToken: 'tok', workflowId: OWN_ID })
    ).resolves.toEqual({ imageIds: [901, 902] });
  });

  // 🔴 RED CONTROL for the items arm: every named workflow is checked, not just the first.
  it('refuses a multi-workflow publish when any one of them was not created under this token', async () => {
    const OLDER = `${VIEWER}-20260901120000000`;
    await expect(
      caller().publishGenerationOutputsStanding({
        blockToken: 'tok',
        items: [
          { workflowId: OWN_ID, imageIndexes: [0] },
          { workflowId: OLDER, imageIndexes: [0] },
        ],
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'only outputs this page made can publish without asking',
    });
    expect(mockPersistBlockWorkflowOutputImage).not.toHaveBeenCalled();
    expect(redisMock.redis.smIsMember).toHaveBeenCalledWith(mountKey('jti_test'), [OWN_ID, OLDER]);
  });

  it('refuses a workflow submitted under another token (another tab or page load)', async () => {
    mountSets.clear();
    mountSets.set(mountKey('jti_other_tab'), new Set([OWN_ID]));
    await expect(standing()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockPersistBlockWorkflowOutputImage).not.toHaveBeenCalled();
  });

  it('fails closed when the record of this page load cannot be read', async () => {
    redisMock.redis.smIsMember.mockRejectedValueOnce(new Error('redis down'));
    await expect(standing()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockPersistBlockWorkflowOutputImage).not.toHaveBeenCalled();
  });

  it('refuses, publishing nothing, once the call cap for the window is spent', async () => {
    mockClaimStandingPublishSlot.mockResolvedValue(false);
    await expect(standing()).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    expect(mockGetWorkflow).not.toHaveBeenCalled();
    expect(mockPersistBlockWorkflowOutputImage).not.toHaveBeenCalled();
  });
});

describe('blocks.publishGenerationOutputsStanding — recorded before anything is minted', () => {
  it('writes one row per call naming every output, before the first image, then stamps it', async () => {
    const order: string[] = [];
    dbMock.dbWrite.blockScopeInvocation.create.mockImplementation(async () => {
      order.push('audit');
      return { id: 7n };
    });
    mockPersistBlockWorkflowOutputImage.mockImplementation(async () => {
      order.push('mint');
      return { imageId: 900 + order.length };
    });

    await standing();

    expect(order[0]).toBe('audit');
    expect(order.filter((o) => o === 'audit')).toHaveLength(1);
    // Through the shared audit writer, with the token's claims threaded.
    expect(mockRecordScopeInvocation).toHaveBeenCalledWith(
      expect.objectContaining({ mustPersist: true, privateRun: false, dev: false })
    );
    expect(dbMock.dbWrite.blockScopeInvocation.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: VIEWER,
          appBlockId: APP_BLOCK_ID,
          endpoint: 'publish:output',
          detail: {
            action: 'publish.outputs',
            consentKind: 'standing',
            items: [
              { workflowId: OWN_ID, outputIndex: 0, imageId: null },
              { workflowId: OWN_ID, outputIndex: 1, imageId: null },
            ],
          },
        }),
      })
    );
    expect(dbMock.dbWrite.blockScopeInvocation.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 7n },
        data: expect.objectContaining({
          detail: expect.objectContaining({ outcome: 'ok', consentKind: 'standing' }),
        }),
      })
    );
  });

  it('marks the row failed when every output fails after it was written', async () => {
    dbMock.dbWrite.blockScopeInvocation.create.mockImplementation(async () => ({ id: 8n }));
    mockPersistBlockWorkflowOutputImage.mockRejectedValue(new Error('upload failed'));
    await expect(standing()).rejects.toThrow();
    expect(dbMock.dbWrite.blockScopeInvocation.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 8n },
        data: expect.objectContaining({
          statusCode: 500,
          detail: expect.objectContaining({ outcome: 'failed', consentKind: 'standing' }),
        }),
      })
    );
  });

  it('publishes NOTHING when the record cannot be written', async () => {
    dbMock.dbWrite.blockScopeInvocation.create.mockRejectedValue(new Error('db down'));
    await expect(standing()).rejects.toThrow();
    expect(mockPersistBlockWorkflowOutputImage).not.toHaveBeenCalled();
  });
});

describe.each([
  [
    'publishGenerationOutputs',
    () => caller().publishGenerationOutputs({ blockToken: 'tok', workflowId: OWN_ID }),
  ],
  ['publishGenerationOutputsStanding', () => standing()],
])('%s — every per-item gate runs', (_name, publish) => {
  it('guard (a): refuses a workflow not bound to this viewer and app block', async () => {
    mockBlockWorkflowOwnedByAppUser.mockResolvedValue(false);
    await expect(publish()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'workflow is not in this app subqueue',
    });
    expect(mockPersistBlockWorkflowOutputImage).not.toHaveBeenCalled();
  });

  it('guard (b): refuses a workflow the calling app did not produce', async () => {
    mockGetWorkflow.mockResolvedValue(
      publishableWorkflow({ tags: ['civitai', `app-block:${OTHER_APP_ID}`] })
    );
    await expect(publish()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'workflow is not tagged for this app',
    });
    expect(mockPersistBlockWorkflowOutputImage).not.toHaveBeenCalled();
  });

  it('refuses a workflow with nothing publishable', async () => {
    mockGetWorkflow.mockResolvedValue(publishableWorkflow({ steps: [] }));
    await expect(publish()).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'workflow has no available outputs to publish',
    });
    expect(mockPersistBlockWorkflowOutputImage).not.toHaveBeenCalled();
  });

  it('refuses over the publish rate limit', async () => {
    mockCheckBlockPublishRateLimit.mockResolvedValue({ allowed: false, retryAfterSeconds: 9 });
    await expect(publish()).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    expect(mockPersistBlockWorkflowOutputImage).not.toHaveBeenCalled();
  });
});

describe('blocks.publishGenerationOutputs — remembering the opt-in', () => {
  const confirmed = (input: Record<string, unknown> = {}, impersonatedBy: number | null = null) =>
    caller(impersonatedBy).publishGenerationOutputs({
      blockToken: 'tok',
      workflowId: OWN_ID,
      ...input,
    });

  it('ticked: saves the opt-in once, against the version key, and records it', async () => {
    await confirmed({ rememberConsent: true, runningVersionSha: 'abc' });
    expect(mockReadVersionKey).toHaveBeenCalledWith(APP_BLOCK_ID, { runningSha: 'abc' });
    expect(mockOptInPublishStanding).toHaveBeenCalledTimes(1);
    expect(mockOptInPublishStanding).toHaveBeenCalledWith({
      userId: VIEWER,
      appBlockId: APP_BLOCK_ID,
      versionKey: VERSION_KEY,
    });
    expect(mockRecordPublishStandingChange).toHaveBeenCalledWith({
      userId: VIEWER,
      appBlockId: APP_BLOCK_ID,
      on: true,
    });
  });

  it('a tab running an older version (key read refuses): saves nothing', async () => {
    mockReadVersionKey.mockResolvedValue(null);
    await confirmed({ rememberConsent: true, runningVersionSha: 'old' });
    expect(mockOptInPublishStanding).not.toHaveBeenCalled();
  });

  it('a request naming no running version: saves nothing', async () => {
    await confirmed({ rememberConsent: true });
    expect(mockOptInPublishStanding).not.toHaveBeenCalled();
  });

  it('unticked: saves nothing', async () => {
    await confirmed();
    expect(mockOptInPublishStanding).not.toHaveBeenCalled();
  });

  it('impersonating: saves nothing, the publish still stands', async () => {
    await expect(
      confirmed({ rememberConsent: true, runningVersionSha: 'abc' }, 1)
    ).resolves.toEqual({
      imageIds: [901, 902],
    });
    expect(mockOptInPublishStanding).not.toHaveBeenCalled();
  });

  it('flag off: saves nothing and writes no Activity row', async () => {
    mockIsStandingFlagOn.mockResolvedValue(false);
    await confirmed({ rememberConsent: true, runningVersionSha: 'abc' });
    expect(mockOptInPublishStanding).not.toHaveBeenCalled();
    expect(mockRecordScopeInvocation).not.toHaveBeenCalled();
  });

  it('a failed opt-in write never fails the publish', async () => {
    mockOptInPublishStanding.mockRejectedValue(new Error('db down'));
    await expect(confirmed({ rememberConsent: true, runningVersionSha: 'abc' })).resolves.toEqual({
      imageIds: [901, 902],
    });
  });

  it('flag on: one Activity row for the call, marked a click', async () => {
    await confirmed();
    await vi.waitFor(() => expect(mockRecordScopeInvocation).toHaveBeenCalledTimes(1));
    expect(mockRecordScopeInvocation).toHaveBeenCalledWith(
      expect.objectContaining({
        endpoint: 'publish:output',
        detail: expect.objectContaining({
          action: 'publish.outputs',
          consentKind: 'click',
          outcome: 'ok',
          items: [
            { workflowId: OWN_ID, outputIndex: 0, imageId: 901 },
            { workflowId: OWN_ID, outputIndex: 1, imageId: 902 },
          ],
        }),
      })
    );
  });
});

describe('the viewer’s own switch-off and list', () => {
  it('turning it off records the change only when an opt-in was on', async () => {
    await caller().optOutPublishStanding({ appBlockId: APP_BLOCK_ID });
    expect(mockOptOutPublishStanding).toHaveBeenCalledWith(VIEWER, APP_BLOCK_ID);
    expect(mockRecordPublishStandingChange).toHaveBeenCalledTimes(1);
    mockOptOutPublishStanding.mockResolvedValue(false);
    await caller().optOutPublishStanding({ appBlockId: APP_BLOCK_ID });
    expect(mockRecordPublishStandingChange).toHaveBeenCalledTimes(1);
  });

  it('lists the viewer’s own opt-ins', async () => {
    await expect(caller().listMyPublishStanding()).resolves.toEqual({
      appBlockIds: [APP_BLOCK_ID],
    });
    expect(mockListPublishStanding).toHaveBeenCalledWith(VIEWER);
  });

  it('refuses an impersonating session on both, and touches nothing', async () => {
    await expect(
      caller(1).optOutPublishStanding({ appBlockId: APP_BLOCK_ID })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(caller(1).listMyPublishStanding()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockOptOutPublishStanding).not.toHaveBeenCalled();
    expect(mockListPublishStanding).not.toHaveBeenCalled();
  });
});
