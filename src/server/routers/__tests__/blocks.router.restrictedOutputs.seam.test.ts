import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 🔴 SEAM GUARD: no snapshot- or listing-producing PROCEDURE hands a block the url of a
 * RESTRICTED output.
 *
 * `block-output-restriction.test.ts` pins the rule on the two producer functions, and
 * `block-output-restriction.producer-ledger.test.ts` pins that every production call
 * site passes the token's ceiling. Neither runs a procedure, so neither sees a procedure
 * that post-processes, re-wraps or re-reads the workflow on its own. This runs each
 * block-reachable read of a finished workflow end to end through the real router with ONE
 * restricted fixture, and asserts the restricted url is absent from the WHOLE reply.
 *
 * The submit replies are covered in `blocks.router.workflow.test.ts` (that suite carries
 * the submit path's mocks). The estimate is a whatIf and has no output to restrict.
 *
 * The batch publish (`items`) is here too, for its mocks: every workflow's guards run before
 * any output is fetched, so one bad item refuses the batch.
 *
 * Mock strategy copied from `blocks.router.workflowScope.test.ts`.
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
  mockCheckBlockPublishRateLimit,
  mockIsAppBlocksEnabled,
  mockIsAppBlocksAuthorEnabled,
  mockUpdateBlockWorkflowStatus,
  mockBlockWorkflowOwnedByAppUser,
  mockSettleCustomComfySpend,
  mockPersistBlockWorkflowOutputImage,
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
  mockCheckBlockPublishRateLimit: vi.fn(async () => ({ allowed: true })),
  mockIsAppBlocksEnabled: vi.fn(async () => true),
  mockIsAppBlocksAuthorEnabled: vi.fn(async () => true),
  mockUpdateBlockWorkflowStatus: vi.fn(async () => undefined),
  mockBlockWorkflowOwnedByAppUser: vi.fn(async () => true),
  mockSettleCustomComfySpend: vi.fn(async () => undefined),
  mockPersistBlockWorkflowOutputImage: vi.fn(),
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
  blockWorkflowOwnedByAppUser: (...a: unknown[]) => mockBlockWorkflowOwnedByAppUser(...(a as [])),
  upsertBlockWorkflowOnSubmit: vi.fn(async () => undefined),
  updateBlockWorkflowStatus: mockUpdateBlockWorkflowStatus,
  listMyBlockWorkflows: vi.fn(async () => ({ items: [], nextCursor: null })),
}));
vi.mock('~/server/services/blocks/custom-comfy-settle.service', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, settleCustomComfySpend: mockSettleCustomComfySpend };
});
// The publish write itself (fetch + re-upload + Image row). Mocked so the session-binding
// cases can observe whether a publish happened at all.
vi.mock('~/server/services/blocks/block-image-upload.service', () => ({
  persistBlockWorkflowOutputImage: (...a: unknown[]) =>
    mockPersistBlockWorkflowOutputImage(...(a as [])),
}));
vi.mock('~/server/services/blocks/user-app-surface.service', () => ({
  recordScopeInvocation: vi.fn(async () => undefined),
}));
vi.mock('~/server/services/user.service', () => ({ getUserById: mockGetUserById }));
/** The media-serve flag, off unless a test turns it on. */
const servingFlag = vi.hoisted(() => ({ on: false, brake: true }));
vi.mock('~/server/flipt/client', async (importOriginal) => {
  const orig = await importOriginal<typeof FliptClient>();
  return {
    ...orig,
    ensureFliptInitialized: async () => undefined,
    readFliptBoolean: ((flag, ...rest) =>
      flag === orig.FLIPT_FEATURE_FLAGS.APP_BLOCKS_IMPERSONATION
        ? Promise.resolve(servingFlag.brake)
        : orig.readFliptBoolean(flag, ...rest)) as typeof orig.readFliptBoolean,
    isFliptSync: (flag: string) =>
      flag === 'app-blocks-workflow-media-serve' ? servingFlag.on : false,
  };
});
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
vi.mock('~/server/utils/block-catalog-rate-limit', () => ({
  checkBlockCatalogRateLimit: (...a: unknown[]) => mockCheckBlockCatalogRateLimit(...(a as [])),
  // `publishGenerationOutputs` charges its OWN (image-weighted) bucket, not the catalog one.
  checkBlockPublishRateLimit: (...a: unknown[]) => mockCheckBlockPublishRateLimit(...(a as [])),
  // …and `pollWorkflow` charges a third, dedicated `:poll:` bucket. Always allowed here: this
  // file is about SCOPE, and a refusal would pre-empt the guard it exists to exercise.
  checkBlockPollRateLimit: async () => ({ allowed: true }),
}));
vi.mock('~/server/middleware.trpc', async () => {
  const { middleware } = await import('~/server/trpc');
  return { rateLimit: () => middleware(({ next }) => next()) };
});

import type * as FliptClient from '~/server/flipt/client';
import { blocksRouter } from '../blocks.router';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { sfwBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';

/** Every read names an available output's kind (all images here). */
const withImageKind = (outputs: readonly object[]) =>
  outputs.map((output) => ('url' in output ? { ...output, kind: 'image' } : output));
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
const OWN_ID = `${VIEWER}-20261114120000000`;

const OK_A = 'https://blobs.example.test/ok-a.png';
const SECRET = 'https://blobs.example.test/restricted-r.png';
const OK_B = 'https://blobs.example.test/ok-b.png';

/**
 * Three outputs; the MIDDLE one is R on a workflow whose `allowMatureContent` is false.
 * Middle, so a producer that drops it from `images` but not `outputs` (or the reverse)
 * shows up as a shifted index.
 */
function restrictedWorkflow(over: Record<string, unknown> = {}) {
  return {
    id: OWN_ID,
    status: 'succeeded',
    createdAt: '2026-11-14T12:00:00.000Z',
    cost: { total: 17 },
    allowMatureContent: false,
    tags: ['civitai', 'app-block', APP_TAG],
    steps: [
      {
        $type: 'customComfy',
        name: 'block-custom-comfy',
        status: 'succeeded',
        output: {
          blobs: [
            { id: 'a', type: 'image', url: OK_A, available: true, nsfwLevel: 'pg' },
            { id: 's', type: 'image', url: SECRET, available: true, nsfwLevel: 'r' },
            { id: 'b', type: 'image', url: OK_B, available: true, nsfwLevel: 'pg13' },
          ],
        },
      },
    ],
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
    blockInstanceId: 'bki_01JQ8XG7YV2K4M6P8R0T2W4Y6C',
    ctx: { slotId: 'none', entityType: 'none' },
    scopes: ['ai:write:budgeted'],
    buzzBudget: 50,
    maxBrowsingLevel: sfwBrowsingLevelsFlag,
    // A viewer whose own level allows everything, so the domain ceiling decides; the
    // viewer-level describe below overrides it.
    viewerBrowsingLevel: 1 | 2 | 4 | 8 | 16,
    ...over,
  };
}

type Session = { id: number } | null;
function fakeCtx(user: Session = null) {
  return {
    acceptableOrigin: true,
    user: user ?? undefined,
    apiKeyId: null,
    tokenScope: TokenScope.Full,
    req: { headers: {} } as never,
    res: { setHeader: () => undefined } as never,
    cache: { edgeTTL: 0 },
    features: { canViewNsfw: false, isBlue: false, isGreen: false, isGreenSession: false } as never,
    track: undefined,
  };
}
const caller = (user: Session = null) => blocksRouter.createCaller(fakeCtx(user) as never);

beforeEach(() => {
  for (const fn of [
    mockVerifyBlockToken,
    mockParseSubjectUserId,
    mockGetOrchestratorToken,
    mockQueryWorkflows,
    mockGetWorkflow,
    mockCancelWorkflow,
    mockGetUserById,
    mockGetSessionUser,
    mockCheckBlockCatalogRateLimit,
    mockCheckBlockPublishRateLimit,
    mockIsAppBlocksEnabled,
    mockIsAppBlocksAuthorEnabled,
    mockUpdateBlockWorkflowStatus,
    mockBlockWorkflowOwnedByAppUser,
    mockSettleCustomComfySpend,
    mockPersistBlockWorkflowOutputImage,
  ]) {
    fn.mockReset();
  }
  resetEnv();
  setEnv({ ORCHESTRATOR_MODE: 'prod' });
  mockIsAppBlocksEnabled.mockImplementation(async () => true);
  mockIsAppBlocksAuthorEnabled.mockImplementation(async () => true);
  mockGetUserById.mockResolvedValue({ id: VIEWER, isModerator: false, tier: 'free' });
  mockGetSessionUser.mockResolvedValue({ id: VIEWER, isModerator: false, tier: 'free' });
  mockParseSubjectUserId.mockImplementation((sub: string) => (sub === 'anon' ? null : VIEWER));
  mockGetOrchestratorToken.mockResolvedValue('orch_token');
  mockCheckBlockCatalogRateLimit.mockResolvedValue({ allowed: true });
  mockCheckBlockPublishRateLimit.mockResolvedValue({ allowed: true });
  mockUpdateBlockWorkflowStatus.mockResolvedValue(undefined);
  mockBlockWorkflowOwnedByAppUser.mockResolvedValue(true);
  mockSettleCustomComfySpend.mockResolvedValue(undefined);
  mockCancelWorkflow.mockResolvedValue(undefined);
  mockGetWorkflow.mockResolvedValue(restrictedWorkflow());
  mockQueryWorkflows.mockResolvedValue({ items: [restrictedWorkflow()], nextCursor: undefined });
  let nextImageId = 701;
  mockPersistBlockWorkflowOutputImage.mockImplementation(async () => ({ imageId: nextImageId++ }));
  dbMock.dbRead.appBlock.findUnique.mockResolvedValue({ status: 'approved' });
});

afterEach(() => {
  resetEnv();
});

/** Every procedure a block reads a finished workflow through, and what it returns. */
const READS = {
  pollWorkflow: () => caller().pollWorkflow({ blockToken: 'tok', workflowId: OWN_ID }),
  cancelWorkflow: () => caller().cancelWorkflow({ blockToken: 'tok', workflowId: OWN_ID }),
  queryAppWorkflows: () => caller().queryAppWorkflows({ blockToken: 'tok' }),
  cancelAppWorkflow: () => caller().cancelAppWorkflow({ blockToken: 'tok', workflowId: OWN_ID }),
} as const;

// SFW token: the R output is above the ceiling. Mature token: the paying pool refused it.
const CASES = [
  ['an SFW app', sfwBrowsingLevelsFlag, 'ceiling'],
  ['a mature app', 1 | 2 | 4 | 8 | 16, 'pool'],
] as const;

describe.each(CASES)('restricted outputs never reach %s', (_label, maxBrowsingLevel, reason) => {
  beforeEach(() => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ maxBrowsingLevel }));
  });

  const EXPECTED_OUTPUTS = [
    { url: OK_A, nsfwLevel: 'pg' },
    { restricted: true, reason },
    { url: OK_B, nsfwLevel: 'pg13' },
  ];

  it.each(Object.keys(READS) as Array<keyof typeof READS>)(
    '%s: the restricted url is nowhere in the reply',
    async (procedure) => {
      const reply = await READS[procedure]();
      expect(JSON.stringify(reply)).not.toContain(SECRET);
      // POSITIVE CONTROL: the reply did carry the workflow's other outputs.
      expect(JSON.stringify(reply)).toContain(OK_B);
    }
  );

  it('pollWorkflow and cancelWorkflow: outputs keeps the position; imageUrls drops it', async () => {
    for (const procedure of ['pollWorkflow', 'cancelWorkflow'] as const) {
      const { snapshot } = await READS[procedure]();
      expect(snapshot.outputs).toStrictEqual(withImageKind(EXPECTED_OUTPUTS));
      expect(snapshot.imageUrls).toStrictEqual([OK_A, OK_B]);
    }
  });

  it('queryAppWorkflows and cancelAppWorkflow: images drops it; outputs keeps the position', async () => {
    const listed = (await READS.queryAppWorkflows()).workflows[0];
    const canceled = (await READS.cancelAppWorkflow()).workflow;
    for (const workflow of [listed, canceled]) {
      expect(workflow.images.map((i) => i.url)).toStrictEqual([OK_A, OK_B]);
      expect(workflow.outputs).toStrictEqual(withImageKind(EXPECTED_OUTPUTS));
    }
  });

  it('publishGenerationOutputs never fetches the restricted output', async () => {
    const all = await caller({ id: VIEWER }).publishGenerationOutputs({
      blockToken: 'tok',
      workflowId: OWN_ID,
    });
    expect(all).toEqual({ imageIds: [701, 702] });
    const fetched = mockPersistBlockWorkflowOutputImage.mock.calls.map(
      (c) => (c[0] as { imageUrl: string }).imageUrl
    );
    expect(fetched).toStrictEqual([OK_A, OK_B]);
  });

  it('publishGenerationOutputs: imageIndexes are positions in outputs, so [2] is OK_B', async () => {
    await caller({ id: VIEWER }).publishGenerationOutputs({
      blockToken: 'tok',
      workflowId: OWN_ID,
      imageIndexes: [2],
    });
    expect(
      mockPersistBlockWorkflowOutputImage.mock.calls.map(
        (c) => (c[0] as { imageUrl: string }).imageUrl
      )
    ).toStrictEqual([OK_B]);
  });

  it("publishGenerationOutputs hands persist each output's media type", async () => {
    const mixed = restrictedWorkflow();
    const blobs = (mixed.steps[0].output as { blobs: Array<Record<string, unknown>> }).blobs;
    blobs[2].type = 'video';
    mockGetWorkflow.mockResolvedValueOnce(mixed);
    await caller({ id: VIEWER }).publishGenerationOutputs({
      blockToken: 'tok',
      workflowId: OWN_ID,
    });
    expect(
      mockPersistBlockWorkflowOutputImage.mock.calls.map((c) => {
        const arg = c[0] as { imageUrl: string; mediaType?: string | null };
        return [arg.imageUrl, arg.mediaType];
      })
    ).toStrictEqual([
      [OK_A, 'image'],
      [OK_B, 'video'],
    ]);
  });

  it('publishGenerationOutputs REFUSES a restricted position and writes nothing', async () => {
    for (const imageIndexes of [[1], [0, 1], [1, 2]]) {
      await expect(
        caller({ id: VIEWER }).publishGenerationOutputs({
          blockToken: 'tok',
          workflowId: OWN_ID,
          imageIndexes,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'output 1 is restricted' });
    }
    expect(mockPersistBlockWorkflowOutputImage).not.toHaveBeenCalled();
  });

  it('a rating that lands late never moves a publish index: [2] is OK_B before and after', async () => {
    const unrated = restrictedWorkflow();
    const blobs = (unrated.steps[0].output as { blobs: Array<Record<string, unknown>> }).blobs;
    delete blobs[1].nsfwLevel;
    mockGetWorkflow.mockResolvedValueOnce(unrated);
    await caller({ id: VIEWER }).publishGenerationOutputs({
      blockToken: 'tok',
      workflowId: OWN_ID,
      imageIndexes: [2],
    });
    // Now rated R on the restricted workflow (the default fixture).
    await caller({ id: VIEWER }).publishGenerationOutputs({
      blockToken: 'tok',
      workflowId: OWN_ID,
      imageIndexes: [2],
    });
    expect(
      mockPersistBlockWorkflowOutputImage.mock.calls.map(
        (c) => (c[0] as { imageUrl: string }).imageUrl
      )
    ).toStrictEqual([OK_B, OK_B]);
  });
});

describe('🔴 F1 — an output still being rated is held, and naming it is refused', () => {
  /** The middle output has no rating yet; an SFW token's rating could still restrict it. */
  function unratedMiddle() {
    // Just finished: inside the rating hold (`isRatingHoldExpired`).
    const workflow = restrictedWorkflow({
      allowMatureContent: undefined,
      completedAt: new Date().toISOString(),
    });
    const blobs = (workflow.steps[0].output as { blobs: Array<Record<string, unknown>> }).blobs;
    delete blobs[1].nsfwLevel;
    return workflow;
  }

  beforeEach(() => {
    mockVerifyBlockToken.mockResolvedValue(validClaims());
    mockGetWorkflow.mockResolvedValue(unratedMiddle());
  });

  it('pollWorkflow holds it: no url, ratingPending set', async () => {
    const { snapshot } = await READS.pollWorkflow();
    expect(snapshot.outputs).toStrictEqual([
      { url: OK_A, nsfwLevel: 'pg', kind: 'image' },
      { pending: true },
      { url: OK_B, nsfwLevel: 'pg13', kind: 'image' },
    ]);
    expect(snapshot.ratingPending).toBe(true);
    // The orchestrator says succeeded; an app is told processing, so an old SDK keeps polling.
    expect(snapshot.status).toBe('processing');
    expect(JSON.stringify(snapshot)).not.toContain(SECRET);
  });

  it("pollWorkflow's own bookkeeping keys on the REAL status while the app is told processing", async () => {
    mockUpdateBlockWorkflowStatus.mockResolvedValue(1 as never);
    const { snapshot } = await READS.pollWorkflow();
    expect(snapshot.status).toBe('processing');
    // The read model records the terminal status and settle runs now, not after the rating.
    expect(mockUpdateBlockWorkflowStatus).toHaveBeenCalledTimes(1);
    expect(mockUpdateBlockWorkflowStatus).toHaveBeenCalledWith({
      workflowId: OWN_ID,
      status: 'succeeded',
    });
    expect(mockSettleCustomComfySpend).toHaveBeenCalledTimes(1);
    expect(mockSettleCustomComfySpend).toHaveBeenCalledWith({
      workflowId: OWN_ID,
      actualCost: 17,
    });
  });

  it('publish of the pending position, or of "every output", is refused and writes nothing', async () => {
    for (const imageIndexes of [[1], undefined]) {
      await expect(
        caller({ id: VIEWER }).publishGenerationOutputs({
          blockToken: 'tok',
          workflowId: OWN_ID,
          ...(imageIndexes ? { imageIndexes } : {}),
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'output 1 is still being rated, try again shortly',
      });
    }
    expect(mockPersistBlockWorkflowOutputImage).not.toHaveBeenCalled();
  });

  it('a rated position beside it still publishes', async () => {
    await caller({ id: VIEWER }).publishGenerationOutputs({
      blockToken: 'tok',
      workflowId: OWN_ID,
      imageIndexes: [2],
    });
    expect(
      mockPersistBlockWorkflowOutputImage.mock.calls.map(
        (c) => (c[0] as { imageUrl: string }).imageUrl
      )
    ).toStrictEqual([OK_B]);
  });

  it('publish of a BLOCKED position is refused', async () => {
    const workflow = restrictedWorkflow({ allowMatureContent: undefined });
    const blobs = (workflow.steps[0].output as { blobs: Array<Record<string, unknown>> }).blobs;
    blobs[1].blockedReason = 'Moderated';
    mockGetWorkflow.mockResolvedValue(workflow);
    await expect(
      caller({ id: VIEWER }).publishGenerationOutputs({
        blockToken: 'tok',
        workflowId: OWN_ID,
        imageIndexes: [1],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'output 1 is not available' });
    expect(mockPersistBlockWorkflowOutputImage).not.toHaveBeenCalled();
  });
});

describe('CONTROL: the same workflow, mature content allowed', () => {
  it('a mature app is handed the R output in position', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ maxBrowsingLevel: 1 | 2 | 4 | 8 | 16 }));
    mockGetWorkflow.mockResolvedValue(restrictedWorkflow({ allowMatureContent: true }));
    const { snapshot } = await READS.pollWorkflow();
    expect(snapshot.imageUrls).toStrictEqual([OK_A, SECRET, OK_B]);
    expect(snapshot.outputs).toStrictEqual([
      { url: OK_A, nsfwLevel: 'pg', kind: 'image' },
      { url: SECRET, nsfwLevel: 'r', kind: 'image' },
      { url: OK_B, nsfwLevel: 'pg13', kind: 'image' },
    ]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 🔴 The output ceiling is the VIEWER's level (#8786): the domain ceiling intersected
// with the token's `viewerBrowsingLevel`, PG without one, and for this SIGNED-IN viewer
// (`sub: user:42`) floored at PG|PG-13 first. Domain PG|PG13|R (7) on a workflow that
// allows mature content, so only the ceiling decides. Outputs pg (1), r (4), pg13 (2);
// viewers PG (1) and PG+R (5), pairwise distinct. A site that passed the domain ceiling
// would hand the PG viewer the R output; one without the floor would lock their PG-13.
describe("🔴 every read and publish judges outputs at the viewer's own level", () => {
  const DOMAIN_TO_R = 1 | 2 | 4;
  const VIEWERS = [
    [
      'a signed-in PG viewer (floored to PG-13)',
      { viewerBrowsingLevel: 1 },
      [
        { url: OK_A, nsfwLevel: 'pg' },
        { restricted: true, reason: 'ceiling' },
        { url: OK_B, nsfwLevel: 'pg13' },
      ],
    ],
    [
      'a token without a viewer level (PG, no floor)',
      { viewerBrowsingLevel: undefined },
      [
        { url: OK_A, nsfwLevel: 'pg' },
        { restricted: true, reason: 'ceiling' },
        { restricted: true, reason: 'ceiling' },
      ],
    ],
    [
      'a signed-in PG+R viewer (floored to PG-13)',
      { viewerBrowsingLevel: 1 | 4 },
      [
        { url: OK_A, nsfwLevel: 'pg' },
        { url: SECRET, nsfwLevel: 'r' },
        { url: OK_B, nsfwLevel: 'pg13' },
      ],
    ],
  ] as const;

  describe.each(VIEWERS)('%s, domain ceiling up to R', (_label, viewer, expected) => {
    beforeEach(() => {
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({ maxBrowsingLevel: DOMAIN_TO_R, ...viewer })
      );
      mockGetWorkflow.mockResolvedValue(restrictedWorkflow({ allowMatureContent: true }));
      mockQueryWorkflows.mockResolvedValue({
        items: [restrictedWorkflow({ allowMatureContent: true })],
        nextCursor: undefined,
      });
    });
    const urls = expected.flatMap((o) => ('url' in o ? [o.url] : []));

    it('pollWorkflow and cancelWorkflow', async () => {
      for (const procedure of ['pollWorkflow', 'cancelWorkflow'] as const) {
        const { snapshot } = await READS[procedure]();
        expect(snapshot.outputs).toStrictEqual(withImageKind(expected));
        expect(snapshot.imageUrls).toStrictEqual(urls);
      }
    });

    it('queryAppWorkflows and cancelAppWorkflow', async () => {
      const listed = (await READS.queryAppWorkflows()).workflows[0];
      const canceled = (await READS.cancelAppWorkflow()).workflow;
      for (const workflow of [listed, canceled]) {
        expect(workflow.outputs).toStrictEqual(withImageKind(expected));
        expect(workflow.images.map((i) => i.url)).toStrictEqual(urls);
      }
    });

    it('publishGenerationOutputs fetches exactly the outputs the viewer may see', async () => {
      await caller({ id: VIEWER }).publishGenerationOutputs({
        blockToken: 'tok',
        workflowId: OWN_ID,
        imageIndexes: [0],
      });
      for (const position of [1, 2]) {
        const call = caller({ id: VIEWER }).publishGenerationOutputs({
          blockToken: 'tok',
          workflowId: OWN_ID,
          imageIndexes: [position],
        });
        if ('url' in expected[position]) await call;
        else
          await expect(call).rejects.toMatchObject({
            code: 'BAD_REQUEST',
            message: `output ${position} is restricted`,
          });
      }
      expect(
        mockPersistBlockWorkflowOutputImage.mock.calls.map(
          (c) => (c[0] as { imageUrl: string }).imageUrl
        )
      ).toStrictEqual(urls);
    });
  });
});

describe('🔴 serving on: publish refuses what the poll restricts', () => {
  const NA = 'https://blobs.example.test/na.png';
  const withNa = () =>
    restrictedWorkflow({
      allowMatureContent: true,
      steps: [
        {
          $type: 'customComfy',
          name: 'block-custom-comfy',
          status: 'succeeded',
          output: {
            blobs: [
              { id: 'a', type: 'image', url: OK_A, available: true, nsfwLevel: 'pg' },
              { id: 'n', type: 'image', url: NA, available: true, nsfwLevel: 'na' },
              { id: 'b', type: 'image', url: OK_B, available: true, nsfwLevel: 'pg13' },
            ],
          },
        },
      ],
    });
  const publish = (imageIndexes: number[]) =>
    caller({ id: VIEWER }).publishGenerationOutputs({
      blockToken: 'tok',
      workflowId: OWN_ID,
      imageIndexes,
    });
  const fetched = () =>
    mockPersistBlockWorkflowOutputImage.mock.calls.map(
      (c) => (c[0] as { imageUrl: string }).imageUrl
    );

  beforeEach(() => {
    servingFlag.on = true;
    mockVerifyBlockToken.mockResolvedValue(validClaims({ maxBrowsingLevel: 1 | 2 | 4 | 8 | 16 }));
    mockGetWorkflow.mockResolvedValue(withNa());
  });
  afterEach(() => {
    servingFlag.on = false;
  });

  it('the poll restricts the `na` output in position', async () => {
    const { snapshot } = await READS.pollWorkflow();
    expect(snapshot.outputs?.[1]).toStrictEqual({ restricted: true, reason: 'unrated' });
  });

  it('publish refuses that position and writes nothing', async () => {
    await expect(publish([1])).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'output 1 is restricted',
    });
    expect(mockPersistBlockWorkflowOutputImage).not.toHaveBeenCalled();
  });

  it('CONTROL: a rated position beside it publishes, from the orchestrator url', async () => {
    await publish([2]);
    expect(fetched()).toStrictEqual([OK_B]);
  });

  it('with serving off the same `na` position is refused too', async () => {
    servingFlag.on = false;
    await expect(publish([1])).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'output 1 is restricted',
    });
    expect(mockPersistBlockWorkflowOutputImage).not.toHaveBeenCalled();
  });

  it('CONTROL: with serving off the rated position beside it publishes', async () => {
    servingFlag.on = false;
    await publish([2]);
    expect(fetched()).toStrictEqual([OK_B]);
  });
});

const WF_A = `${VIEWER}-20261114120000001`;
const WF_B = `${VIEWER}-20261114120000002`;
const url = (workflowId: string, i: number) => `https://blobs.example.test/${workflowId}-${i}.mp4`;

/**
 * A finished workflow of this app with `count` usable outputs. `restrictedAt` rates that
 * position R on a workflow that does not allow mature content, so it is restricted.
 */
function batchWorkflow(
  id: string,
  { count = 2, restrictedAt }: { count?: number; restrictedAt?: number } = {}
) {
  return {
    id,
    status: 'succeeded',
    createdAt: '2026-11-14T12:00:00.000Z',
    cost: { total: 17 },
    allowMatureContent: false,
    tags: ['civitai', 'app-block', APP_TAG],
    steps: [
      {
        $type: 'customComfy',
        name: 'block-custom-comfy',
        status: 'succeeded',
        output: {
          blobs: Array.from({ length: count }, (_, i) => ({
            id: `${id}-${i}`,
            type: 'video',
            url: url(id, i),
            available: true,
            nsfwLevel: i === restrictedAt ? 'r' : 'pg',
          })),
        },
      },
    ],
  };
}

const batchImageIds: Record<string, number> = {
  [url(WF_A, 0)]: 101,
  [url(WF_A, 1)]: 102,
  [url(WF_B, 0)]: 201,
  [url(WF_B, 1)]: 202,
};
const publish = (input: Record<string, unknown>) =>
  caller({ id: VIEWER }).publishGenerationOutputs({ blockToken: 'tok', ...input } as never);

describe('publishGenerationOutputs with items: several workflows under one consent', () => {
  beforeEach(() => {
    mockVerifyBlockToken.mockResolvedValue(validClaims());
    mockGetWorkflow.mockImplementation(async ({ path }: { path: { workflowId: string } }) =>
      batchWorkflow(path.workflowId)
    );
    // Each output's image id is derived from its url, so a result can be checked by position.
    mockPersistBlockWorkflowOutputImage.mockImplementation(
      async ({ imageUrl }: { imageUrl: string }) => ({ imageId: batchImageIds[imageUrl] })
    );
  });

  it("publishes every workflow's outputs and maps each output to its image, in request order", async () => {
    const result = await publish({
      items: [
        { workflowId: WF_B, imageIndexes: [1] },
        { workflowId: WF_A, imageIndexes: [0, 1] },
      ],
    });
    expect(result).toEqual({
      imageIds: [202, 101, 102],
      items: [
        { workflowId: WF_B, published: [{ index: 1, imageId: 202 }], failedIndexes: [] },
        {
          workflowId: WF_A,
          published: [
            { index: 0, imageId: 101 },
            { index: 1, imageId: 102 },
          ],
          failedIndexes: [],
        },
      ],
    });
    expect(mockPersistBlockWorkflowOutputImage).toHaveBeenCalledWith(
      expect.objectContaining({ imageUrl: url(WF_B, 1), mediaType: 'video', userId: VIEWER })
    );
  });

  it('a single workflowId still returns only imageIds', async () => {
    await expect(publish({ workflowId: WF_A, imageIndexes: [0, 1] })).resolves.toEqual({
      imageIds: [101, 102],
    });
  });

  it("one workflow that is not this app's refuses the whole batch before anything is fetched", async () => {
    // The hoisted mock is typed with no parameters; this one reads the workflow it is asked about.
    mockBlockWorkflowOwnedByAppUser.mockImplementation(
      (async ({ workflowId }: { workflowId: string }) => workflowId !== WF_B) as never
    );
    await expect(
      publish({
        items: [
          { workflowId: WF_A, imageIndexes: [0, 1] },
          { workflowId: WF_B, imageIndexes: [0, 1] },
        ],
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: `workflow ${WF_B}: workflow is not in this app subqueue`,
    });
    expect(mockPersistBlockWorkflowOutputImage).not.toHaveBeenCalled();
  });

  it('one restricted output named in one item refuses the whole batch, nothing fetched', async () => {
    mockGetWorkflow.mockImplementation(async ({ path }: { path: { workflowId: string } }) =>
      batchWorkflow(path.workflowId, path.workflowId === WF_B ? { restrictedAt: 0 } : {})
    );
    await expect(
      publish({
        items: [
          { workflowId: WF_A, imageIndexes: [0, 1] },
          { workflowId: WF_B, imageIndexes: [0] },
        ],
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: `workflow ${WF_B}: output 0 is restricted`,
    });
    expect(mockPersistBlockWorkflowOutputImage).not.toHaveBeenCalled();
  });

  it('an output index that does not exist refuses a batch (a single publish skips it)', async () => {
    await expect(
      publish({ items: [{ workflowId: WF_A, imageIndexes: [0, 5] }] })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: `workflow ${WF_A}: output 5 does not exist`,
    });
    expect(mockPersistBlockWorkflowOutputImage).not.toHaveBeenCalled();
    await expect(publish({ workflowId: WF_A, imageIndexes: [0, 5] })).resolves.toEqual({
      imageIds: [101],
    });
  });

  it('more than 20 outputs in total is refused, not truncated', async () => {
    const ids = Array.from({ length: 11 }, (_, i) => `${VIEWER}-2026111412000010${i}`);
    await expect(
      publish({ items: ids.map((workflowId) => ({ workflowId, imageIndexes: [0, 1] })) })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'a batch publishes at most 20 outputs; this one names 22',
    });
    expect(mockPersistBlockWorkflowOutputImage).not.toHaveBeenCalled();
  });

  it('charges one rate token per workflow before reading any, then the remainder before fetching', async () => {
    await publish({
      items: [
        { workflowId: WF_A, imageIndexes: [0] },
        { workflowId: WF_B, imageIndexes: [0, 1] },
      ],
    });
    const install = validClaims().blockInstanceId;
    // 2 workflows up front, then 3 outputs - 2 already charged.
    expect(mockCheckBlockPublishRateLimit.mock.calls).toEqual([
      [install, 2],
      [install, 1],
    ]);
    const [firstCharge] = mockCheckBlockPublishRateLimit.mock.invocationCallOrder;
    expect(firstCharge).toBeLessThan(mockGetWorkflow.mock.invocationCallOrder[0]);
  });

  it('a single publish of a workflow with more than 20 outputs still publishes the first 20', async () => {
    mockGetWorkflow.mockResolvedValue(batchWorkflow(WF_A, { count: 25 }));
    await publish({ workflowId: WF_A });
    expect(mockPersistBlockWorkflowOutputImage).toHaveBeenCalledTimes(20);
  });

  it('a refused up-front charge reads no workflow and fetches nothing', async () => {
    mockCheckBlockPublishRateLimit.mockResolvedValueOnce({
      allowed: false,
      retryAfterSeconds: 30,
    } as never);
    await expect(
      publish({
        items: [
          { workflowId: WF_A, imageIndexes: [0, 1] },
          { workflowId: WF_B, imageIndexes: [0, 1] },
        ],
      })
    ).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    });
    expect(mockGetWorkflow).not.toHaveBeenCalled();
    expect(mockPersistBlockWorkflowOutputImage).not.toHaveBeenCalled();
  });

  it('an output that fails to publish is listed in failedIndexes; the rest still publish', async () => {
    mockPersistBlockWorkflowOutputImage.mockImplementation(
      async ({ imageUrl }: { imageUrl: string }) => {
        if (imageUrl === url(WF_A, 1)) throw new Error('fetch failed');
        return { imageId: batchImageIds[imageUrl] };
      }
    );
    const result = await publish({
      items: [
        { workflowId: WF_A, imageIndexes: [0, 1] },
        { workflowId: WF_B, imageIndexes: [0, 1] },
      ],
    });
    expect(result).toMatchObject({
      imageIds: [101, 201, 202],
      items: [
        { workflowId: WF_A, published: [{ index: 0, imageId: 101 }], failedIndexes: [1] },
        { workflowId: WF_B, failedIndexes: [] },
      ],
    });
  });

  it('fetches several outputs at once, never more than 4', async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `${VIEWER}-2026111412000020${i}`);
    let inFlight = 0;
    let most = 0;
    mockPersistBlockWorkflowOutputImage.mockImplementation(async () => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return { imageId: 1 };
    });
    await publish({ items: ids.map((workflowId) => ({ workflowId, imageIndexes: [0, 1] })) });
    expect(mockPersistBlockWorkflowOutputImage).toHaveBeenCalledTimes(20);
    expect(most).toBe(4);
  });

  it.each([
    [
      'both workflowId and items',
      { workflowId: WF_A, items: [{ workflowId: WF_B, imageIndexes: [0, 1] }] },
    ],
    ['neither', {}],
    [
      'imageIndexes outside the items',
      { items: [{ workflowId: WF_A, imageIndexes: [0, 1] }], imageIndexes: [0] },
    ],
    [
      'the same workflow twice',
      {
        items: [
          { workflowId: WF_A, imageIndexes: [0, 1] },
          { workflowId: WF_A, imageIndexes: [0, 1] },
        ],
      },
    ],
    ['no items', { items: [] }],
    ['an item without imageIndexes', { items: [{ workflowId: WF_A }] }],
    ['an item with empty imageIndexes', { items: [{ workflowId: WF_A, imageIndexes: [] }] }],
  ])('refuses %s', async (_label, input) => {
    await expect(publish(input)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockGetWorkflow).not.toHaveBeenCalled();
  });
});

describe('publishGenerationOutputs — a staff act-as token, re-checked at use', () => {
  const MOD = 5;
  beforeEach(() => {
    servingFlag.brake = true;
    setEnv({ STAFF_ACT_AS_MODERATORS: [MOD], STAFF_ACT_AS_ACCOUNTS: [VIEWER] });
    dbMock.dbWrite.appBlock.findUnique.mockResolvedValue({ app: { userId: VIEWER } } as never);
    mockVerifyBlockToken.mockResolvedValue(
      validClaims({
        maxBrowsingLevel: sfwBrowsingLevelsFlag,
        impersonatedBy: MOD,
        staffActAs: true,
        impExp: Date.now() + 600_000,
        impId: 'i',
      })
    );
  });
  const publish = () =>
    caller({ id: VIEWER }).publishGenerationOutputs({ blockToken: 'tok', workflowId: OWN_ID });

  it('publishes with the brake on, and is refused once it is turned off', async () => {
    await expect(publish()).resolves.toEqual({ imageIds: [701, 702] });
    servingFlag.brake = false;
    await expect(publish()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: expect.stringContaining('staff_act_as_cap'),
    });
    expect(mockPersistBlockWorkflowOutputImage).toHaveBeenCalledTimes(2);
  });
});
