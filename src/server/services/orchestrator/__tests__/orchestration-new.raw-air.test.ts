import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getSurfaceKeyFor } from '@civitai/shared/basemodel2';

/**
 * Raw orchestrator-blob AIR resources (training epochs without a ModelVersion
 * row) in `createWorkflowStepsFromGraph`.
 *
 * The load-bearing property is OWNERSHIP: a blob key is unguessable but that is
 * not authorization, so a raw AIR is accepted only when the accompanying
 * workflowId — fetched with the CALLER'S orchestrator token — contains an epoch
 * whose blob id matches the AIR's key. Every rejection case below is the revert
 * signal for one clause of that check; the accept case is the positive control
 * proving the path is reachable in this fixture (without it, each rejection
 * would also pass if the whole raw-AIR branch stopped running).
 *
 * The mock preamble mirrors `orchestration-new.poi-benign-phrases.test.ts`:
 * it keeps the heavy DB module graph inert so the module imports. The fixture
 * carries NO model, so `getResourceData` (mocked to `[]`) contributes nothing
 * and the raw-AIR validation is the first resource gate that can throw.
 */

const { mockGetWorkflow, mockGetHighestTierSubscription } = vi.hoisted(() => ({
  mockGetWorkflow: vi.fn(),
  mockGetHighestTierSubscription: vi.fn(),
}));

vi.mock('~/server/services/orchestrator/workflows', async (importOriginal) => ({
  ...(await importOriginal<typeof WorkflowsMod>()),
  getWorkflow: mockGetWorkflow,
}));
// Only the token-threading tests reach the audit (they enter through
// `generateFromGraph`); it is a redis/DB/external-moderation read this fixture
// cannot satisfy, and its verdict is irrelevant to what those tests pin.
vi.mock('~/server/services/orchestrator/promptAuditing', async (importOriginal) => ({
  ...(await importOriginal<typeof PromptAuditingMod>()),
  auditPromptServer: vi.fn(async () => undefined),
}));
vi.mock('~/server/services/subscriptions.service', () => ({
  getHighestTierSubscription: (...args: unknown[]) => mockGetHighestTierSubscription(...args),
}));
vi.mock('~/server/redis/fail-open-log', () => ({ logSysRedisFailOpen: vi.fn() }));
vi.mock('~/server/db/pgDb', () => ({ pgDbReadLong: {}, pgDbRead: {}, pgDbWrite: {} }));
vi.mock('~/server/db/db-lag-helpers', () => ({
  getDbWithoutLag: vi.fn(),
  getDbWithoutLagBatch: vi.fn(),
  preventReplicationLag: vi.fn(),
}));
vi.mock('~/server/db/datapacketDb', () => ({ datapacketDbRead: {}, datapacketDbWrite: {} }));
vi.mock('~/server/clickhouse/client', () => ({ clickhouse: {} }));
vi.mock('~/server/search-index', () => ({}));
vi.mock('@civitai/db', () => ({
  createLagTracker: vi.fn(() => ({})),
  loadDbEnv: vi.fn(() => ({})),
}));
vi.mock('~/server/services/generation/generation.service', () => ({
  resolveTestingAccess: vi.fn(async () => false),
  getGateRules: vi.fn(async () => []),
  getSelfHostedDisabledBaseModels: vi.fn(() => [] as string[]),
  getResourceData: vi.fn(async () => []),
}));
vi.mock('~/server/services/image.service', () => ({
  getAllImages: vi.fn(),
  enqueueImageIngestion: vi.fn(),
  imagesForModelVersionsCache: {},
}));

import type * as WorkflowsMod from '~/server/services/orchestrator/workflows';
import type * as PromptAuditingMod from '~/server/services/orchestrator/promptAuditing';
import type { GenerationCtx } from '~/shared/generation/context';
import { resetHybridNodes } from '~/__tests__/mocks/hybrid';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { REDIS_KEYS } from '~/server/redis/client';
import { getResourceData } from '~/server/services/generation/generation.service';
import {
  createWorkflowStepsFromGraph,
  formatGenerationResponse2,
  generateFromGraph,
  whatIfFromGraph,
} from '~/server/services/orchestrator/orchestration-new.service';
import { nanoBananaVersionIds } from '~/shared/form-graph/generation/image/nano-banana.graph';
import { rawAirResourceId } from '~/shared/utils/air';

const USER_ID = 5;
const WORKFLOW_ID = `${USER_ID}-1700000000000`;
const BLOB_KEY = 'blobkey123';
const AIR = `urn:air:sdxl:lora:orchestrator:blob@${BLOB_KEY}`;
const TOKEN = 'caller-orchestrator-token';

const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString();

/** AI-Toolkit shape: the epoch's blob id lives at `epochs[].model.id`. */
function workflowWithEpoch({
  completedAt,
  status = 'succeeded',
  trainedEcosystem,
  epochAvailable,
}: {
  completedAt?: string;
  status?: string;
  trainedEcosystem?: string;
  epochAvailable?: boolean;
} = {}) {
  return {
    steps: [
      {
        completedAt,
        status,
        ...(trainedEcosystem ? { input: { ecosystem: trainedEcosystem } } : {}),
        output: {
          epochs: [
            { epochNumber: 3, model: { id: BLOB_KEY, url: null, available: epochAvailable } },
          ],
        },
      },
    ],
  };
}

function rawAirResource(overrides?: Record<string, unknown>) {
  // The id must be the FNV hash of the (possibly overridden) AIR, or the pairing check
  // rejects before the behavior a test means to exercise.
  const air = (overrides?.air as string) ?? AIR;
  return {
    id: rawAirResourceId(air),
    model: { type: 'LORA' },
    strength: 0.8,
    air,
    workflowId: WORKFLOW_ID,
    name: 'my epoch',
    ...overrides,
  };
}

/** The error message this submission produced, or `''` when it produced none
 * before the raw-AIR gates (later step-assembly failures are irrelevant here —
 * the negative assertions match specific refusal messages, not "no error"). */
async function submit({
  resource = rawAirResource(),
  baseModel = 'SDXL 1.0',
  noToken = false,
}: {
  resource?: Record<string, unknown>;
  baseModel?: string;
  noToken?: boolean;
} = {}) {
  const error = await createWorkflowStepsFromGraph({
    data: {
      prompt: 'test',
      surface: getSurfaceKeyFor(baseModel),
      baseModel,
      resources: [resource],
    } as never,
    user: { id: USER_ID, isModerator: false },
    orchestratorToken: noToken ? undefined : TOKEN,
  }).then(
    () => undefined,
    (e: unknown) => e
  );
  if (error === undefined) return '';
  return error instanceof Error ? error.message : String(error);
}

beforeEach(() => {
  // The ownership fetch is memoised through `fetchThroughCache`; resetting the
  // canonical redis mock between tests restores its cache-miss default so each
  // test's getWorkflow call-count assertions see only their own traffic.
  resetHybridNodes();
  // fetchThroughCache's stampede lock: the canonical redis mock has no default
  // for this command, and an `undefined` lock spins the 5s retry loop to
  // exhaustion instead of fetching.
  redisMock.redis.setNxKeepTtlWithEx.mockResolvedValue(true);
  mockGetWorkflow.mockReset();
  mockGetHighestTierSubscription.mockReset();
  mockGetHighestTierSubscription.mockResolvedValue({ id: 'sub' });
  mockGetWorkflow.mockResolvedValue(workflowWithEpoch({ completedAt: daysAgo(1) }));
});

describe('raw-AIR resource ownership validation', () => {
  it('CONTROL: accepts a blob the caller-token workflow contains, fetching with that token', async () => {
    const message = await submit();

    expect(message).not.toMatch(/epoch resource/i);
    expect(mockGetWorkflow).toHaveBeenCalledTimes(1);
    expect(mockGetWorkflow).toHaveBeenCalledWith({
      token: TOKEN,
      path: { workflowId: WORKFLOW_ID },
    });
    // The derived ownership proof is cached under the CALLER'S id — the key
    // segment that keeps one user's cache entry from serving another's request.
    expect(redisMock.redis.packed.get).toHaveBeenCalledWith(
      `${REDIS_KEYS.CACHES.TRAINING_EPOCH_BLOBS}:${USER_ID}:${WORKFLOW_ID}`,
      expect.anything()
    );
  });

  it('accepts a legacy epoch matched via its blob URL', async () => {
    mockGetWorkflow.mockResolvedValue({
      steps: [
        {
          completedAt: daysAgo(1),
          status: 'succeeded',
          output: { epochs: [{ blobUrl: `https://x/v2/consumer/blobs/${BLOB_KEY}?q=1` }] },
        },
      ],
    });

    const message = await submit();
    expect(message).not.toMatch(/epoch resource/i);
    expect(message).not.toMatch(/has expired/);
  });

  it('rejects a blob the referenced workflow does NOT contain', async () => {
    mockGetWorkflow.mockResolvedValue({
      steps: [{ output: { epochs: [{ epochNumber: 1, model: { id: 'some-other-blob' } }] } }],
    });

    expect(await submit()).toMatch(/does not belong to the referenced training workflow/);
  });

  it('rejects a raw AIR without a workflowId', async () => {
    expect(await submit({ resource: rawAirResource({ workflowId: undefined }) })).toMatch(
      /must reference the training workflow/
    );
    expect(mockGetWorkflow).not.toHaveBeenCalled();
  });

  it('rejects a workflowId whose owner prefix names another user, without fetching', async () => {
    expect(await submit({ resource: rawAirResource({ workflowId: '999-1700000000000' }) })).toMatch(
      /do not have access/
    );
    expect(mockGetWorkflow).not.toHaveBeenCalled();
  });

  it('rejects a workflowId whose owner cannot be read — unreadable is a refusal, not a fall-through', async () => {
    expect(
      await submit({ resource: rawAirResource({ workflowId: 'not-a-parseable-id' }) })
    ).toMatch(/do not have access/);
    expect(mockGetWorkflow).not.toHaveBeenCalled();
  });

  it('rejects a resource whose id is not the hash of its AIR', async () => {
    expect(await submit({ resource: rawAirResource({ id: -999 }) })).toMatch(
      /mismatched resource id/
    );
    expect(mockGetWorkflow).not.toHaveBeenCalled();
  });

  it('rejects an owned blob relabeled under a different ecosystem than the run trained on', async () => {
    mockGetWorkflow.mockResolvedValue(
      workflowWithEpoch({ completedAt: daysAgo(1), trainedEcosystem: 'flux1' })
    );
    expect(await submit()).toMatch(/does not match the ecosystem its training run used/);
  });

  it('accepts the AIR when its ecosystem matches what the run trained on', async () => {
    mockGetWorkflow.mockResolvedValue(
      workflowWithEpoch({ completedAt: daysAgo(1), trainedEcosystem: 'sdxl' })
    );
    expect(await submit()).not.toMatch(/epoch resource/i);
  });

  it('does not count an unfinished checkpoint (available: false) as an owned blob', async () => {
    mockGetWorkflow.mockResolvedValue(
      workflowWithEpoch({ completedAt: daysAgo(1), epochAvailable: false })
    );
    expect(await submit()).toMatch(/does not belong to the referenced training workflow/);
  });

  it('rejects when the path has no orchestrator token (e.g. the App Blocks bridge)', async () => {
    expect(await submit({ noToken: true })).toMatch(/not supported on this generation path/);
    expect(mockGetWorkflow).not.toHaveBeenCalled();
  });

  it('rejects an AIR whose ecosystem family differs from the request base model', async () => {
    expect(await submit({ baseModel: 'Flux.1 D' })).toMatch(/not compatible with the selected/);
    expect(mockGetWorkflow).not.toHaveBeenCalled();
  });

  it('accepts a base model of a CHILD ecosystem in the same family as the AIR (Pony → sdxl)', async () => {
    expect(await submit({ baseModel: 'Pony' })).not.toMatch(/epoch resource/i);
  });

  it('rejects an AIR naming an unknown ecosystem', async () => {
    expect(
      await submit({
        resource: rawAirResource({ air: `urn:air:notaneco:lora:orchestrator:blob@${BLOB_KEY}` }),
      })
    ).toMatch(/unknown ecosystem/);
  });

  // A training name that is no base model's AIR, such as `flux2klein`.
  it('accepts an AIR naming what some base model trains under', async () => {
    const air = `urn:air:flux2klein:lora:orchestrator:blob@${BLOB_KEY}`;
    expect(
      await submit({ resource: rawAirResource({ air }), baseModel: 'Flux.2 Klein 9B' })
    ).not.toMatch(/epoch resource/i);
  });

  it('rejects a non-blob orchestrator AIR (an epoch jobId AIR is not a raw blob)', async () => {
    expect(
      await submit({
        resource: rawAirResource({
          air: 'urn:air:sdxl:lora:orchestrator:somejob@file.safetensors',
        }),
      })
    ).toMatch(/Invalid epoch resource/);
  });

  it('lets a user with no subscription generate with their own raw-AIR epoch', async () => {
    mockGetHighestTierSubscription.mockResolvedValue(null);

    const message = await submit();
    expect(message).not.toMatch(/subscription/);
    expect(message).not.toMatch(/epoch resource/i);
    expect(mockGetWorkflow).toHaveBeenCalledTimes(1);
  });

  it('keeps a no-subscription raw-AIR epoch generation flagged private', async () => {
    mockGetHighestTierSubscription.mockResolvedValue(null);

    vi.mocked(getResourceData).mockResolvedValueOnce([
      {
        id: 100,
        name: 'base',
        canGenerate: true,
        availability: 'Public',
        baseModel: 'SDXL 1.0',
        air: 'urn:air:sdxl:checkpoint:civitai:10@100',
        model: { id: 10, type: 'Checkpoint', poi: false },
      },
    ] as never);
    const result = await createWorkflowStepsFromGraph({
      data: {
        workflow: 'txt2img',
        prompt: 'test',
        baseModel: 'SDXL 1.0',
        surface: 'SDXL',
        aspectRatio: '1:1',
        quantity: 1,
        model: { id: 100, model: { type: 'Checkpoint' } },
        resources: [rawAirResource()],
      } as never,
      user: { id: USER_ID, isModerator: false },
      orchestratorToken: TOKEN,
    });

    expect(result.workflowMetadata).toMatchObject({ isPrivateGeneration: true });
  });

  it.each([
    ['an unpublished Draft LoRA', true, { isPrivateGeneration: true }],
    ['a published public LoRA', false, { isPrivateGeneration: false }],
  ])('flags %s per its isPrivate, with no subscription', async (_, isPrivate, expected) => {
    mockGetHighestTierSubscription.mockResolvedValue(null);

    vi.mocked(getResourceData).mockResolvedValueOnce([
      {
        id: 100,
        name: 'base',
        canGenerate: true,
        availability: 'Public',
        baseModel: 'SDXL 1.0',
        air: 'urn:air:sdxl:checkpoint:civitai:10@100',
        model: { id: 10, type: 'Checkpoint', poi: false },
      },
      {
        id: 200,
        name: 'epoch 3',
        canGenerate: true,
        availability: 'Public',
        isPrivate,
        baseModel: 'SDXL 1.0',
        air: 'urn:air:sdxl:lora:civitai:20@200',
        model: { id: 20, type: 'LORA', poi: false },
      },
    ] as never);
    const result = await createWorkflowStepsFromGraph({
      data: {
        workflow: 'txt2img',
        prompt: 'test',
        baseModel: 'SDXL 1.0',
        surface: 'SDXL',
        aspectRatio: '1:1',
        quantity: 1,
        model: { id: 100, model: { type: 'Checkpoint' } },
        resources: [{ id: 200, model: { type: 'LORA' }, strength: 1 }],
      } as never,
      user: { id: USER_ID, isModerator: false },
      orchestratorToken: TOKEN,
    });

    expect(mockGetHighestTierSubscription).not.toHaveBeenCalled();
    expect(result.workflowMetadata).toMatchObject(expected);
    expect(result.capOutput).toBe(isPrivate);
  });

  it("refuses a user with no subscription another user's raw-AIR epoch", async () => {
    mockGetHighestTierSubscription.mockResolvedValue(null);

    expect(await submit({ resource: rawAirResource({ workflowId: '999-1700000000000' }) })).toMatch(
      /do not have access/
    );
  });
});

describe('subscription gate for ModelVersion resources', () => {
  const VERSION_ID = 4242;
  function versionRow(overrides: Record<string, unknown>) {
    return {
      id: VERSION_ID,
      name: 'my version',
      canGenerate: true,
      availability: 'Public',
      model: { id: 1, type: 'LORA', poi: false },
      ...overrides,
    };
  }
  async function submitVersion() {
    return submit({ resource: { id: VERSION_ID, model: { type: 'LORA' }, strength: 0.8 } });
  }

  it('lets an owner with no subscription generate with their own epoch', async () => {
    mockGetHighestTierSubscription.mockResolvedValue(null);
    vi.mocked(getResourceData).mockResolvedValueOnce([
      versionRow({ epochDetails: { epochNumber: 3, isExpired: false } }),
    ] as never);

    expect(await submitVersion()).not.toMatch(/subscription/);
    expect(getResourceData).toHaveBeenCalled();
    expect(mockGetHighestTierSubscription).not.toHaveBeenCalled();
  });

  it("refuses someone else's unpublished epoch", async () => {
    vi.mocked(getResourceData).mockResolvedValueOnce([
      versionRow({ canGenerate: false, epochDetails: { epochNumber: 3, isExpired: false } }),
    ] as never);

    expect(await submitVersion()).toMatch(/not available for generation/);
  });

  it('still requires a subscription for a Private model', async () => {
    mockGetHighestTierSubscription.mockResolvedValue(null);
    vi.mocked(getResourceData).mockResolvedValueOnce([
      versionRow({ availability: 'Private' }),
    ] as never);

    expect(await submitVersion()).toMatch(/require an active subscription/);
  });
});

describe('epoch generation window (15-day parity with ModelVersion epochs)', () => {
  it('accepts an epoch whose training completed inside the window', async () => {
    mockGetWorkflow.mockResolvedValue(workflowWithEpoch({ completedAt: daysAgo(14) }));

    const message = await submit();

    expect(message).not.toMatch(/has expired/);
    expect(message).not.toMatch(/epoch resource/i);
  });

  it('rejects an epoch past the window with the same message as the ModelVersion path', async () => {
    mockGetWorkflow.mockResolvedValue(workflowWithEpoch({ completedAt: daysAgo(16) }));

    expect(await submit()).toMatch(/has expired\. Make it a private model to continue using it\./);
  });

  it('accepts an epoch from a training that has not completed yet', async () => {
    // A still-RUNNING step reports no completion date; its window has not
    // started, so mid-training epochs stay generatable.
    mockGetWorkflow.mockResolvedValue(
      workflowWithEpoch({ completedAt: undefined, status: 'processing' })
    );

    const message = await submit();
    expect(message).not.toMatch(/has expired/);
    expect(message).not.toMatch(/epoch resource/i);
  });

  it('rejects an epoch from a TERMINAL step with no completion date (canceled run)', async () => {
    // Canceling a run after its last saved epoch leaves completedAt null; a
    // null date must not read as "window never started" there, or the epoch
    // stays generatable forever.
    mockGetWorkflow.mockResolvedValue(
      workflowWithEpoch({ completedAt: undefined, status: 'canceled' })
    );

    expect(await submit()).toMatch(/has expired\. Make it a private model to continue using it\./);
  });

  it('rejects a null completion date when the step status is missing entirely', async () => {
    // Fail closed: a real orchestrator step always carries a status, and a
    // legitimately completed run always has completedAt.
    mockGetWorkflow.mockResolvedValue({
      steps: [{ output: { epochs: [{ epochNumber: 3, model: { id: BLOB_KEY, url: null } }] } }],
    });

    expect(await submit()).toMatch(/has expired/);
  });
});

describe('ownership-fetch caching', () => {
  it('serves a cached derivation without refetching the workflow', async () => {
    redisMock.redis.packed.get.mockResolvedValue({
      data: { blobKeys: [BLOB_KEY], completedAt: daysAgo(1), stepStatus: 'succeeded' },
      cachedAt: Date.now(),
    });

    const message = await submit();

    expect(message).not.toMatch(/epoch resource/i);
    expect(mockGetWorkflow).not.toHaveBeenCalled();
  });

  it('a cached derivation still enforces the expiry window', async () => {
    redisMock.redis.packed.get.mockResolvedValue({
      data: { blobKeys: [BLOB_KEY], completedAt: daysAgo(16), stepStatus: 'succeeded' },
      cachedAt: Date.now(),
    });

    expect(await submit()).toMatch(/has expired/);
    expect(mockGetWorkflow).not.toHaveBeenCalled();
  });
});

/**
 * Pins the `orchestratorToken: token` threading in `generateFromGraph` and
 * `whatIfFromGraph` — the service-boundary callers of
 * `createWorkflowStepsFromGraph`. Deleting either threading line makes the
 * raw-AIR validation reject with "not supported on this generation path"
 * before `getWorkflow` is ever reached, so the assertion below goes red.
 * The submissions themselves die later in step assembly (the shared
 * `@civitai/orchestration-client` mock has no TimeSpan constructor) — irrelevant here.
 */
describe('orchestratorToken threading at the service boundary', () => {
  const externalCtx = (): GenerationCtx => ({
    limits: { maxQuantity: 4, maxResources: 10, vidQuantity: 1 },
    user: { isMember: true, tier: 'bronze' },
    flags: {},
    selfHostedDisabledBaseModels: [],
    selfHostedMode: 'enabled',
    gateRules: [],
  });
  const graphInput = () => ({
    workflow: 'txt2img',
    ecosystem: 'SDXL',
    model: { id: 128078 },
    resources: [rawAirResource()],
    prompt: 'a cat',
    sampler: 'Euler',
    steps: 25,
    quantity: 1,
    priority: 'low',
  });

  it('generateFromGraph hands its token to the raw-AIR ownership fetch', async () => {
    await generateFromGraph({
      input: graphInput(),
      externalCtx: externalCtx(),
      token: TOKEN,
      userId: USER_ID,
      isModerator: false,
    }).catch(() => undefined);

    expect(mockGetWorkflow).toHaveBeenCalledWith({
      token: TOKEN,
      path: { workflowId: WORKFLOW_ID },
    });
  });

  it('whatIfFromGraph hands its token to the raw-AIR ownership fetch', async () => {
    await whatIfFromGraph({
      input: graphInput(),
      externalCtx: externalCtx(),
      token: TOKEN,
      userId: USER_ID,
      isModerator: false,
    }).catch(() => undefined);

    expect(mockGetWorkflow).toHaveBeenCalledWith({
      token: TOKEN,
      path: { workflowId: WORKFLOW_ID },
    });
  });
});

/**
 * Read path: `formatGenerationResponse2` hydrates every stored resource via
 * `getResourceData` (a ModelVersion lookup), which cannot resolve a raw-AIR
 * entry's synthetic negative id. Before the fix the entry was silently dropped
 * from the queue item's resource list; now it is rebuilt from its stored
 * fields. `getResourceData` is mocked to `[]`, so anything surviving in the
 * output can only have come from the raw-AIR pass-through.
 */
describe('read path: formatGenerationResponse2 keeps raw-AIR resources', () => {
  const storedWorkflow = () =>
    ({
      id: 'wf-read-1',
      status: 'succeeded',
      createdAt: new Date().toISOString(),
      metadata: {
        params: { prompt: 'test', ecosystem: 'SDXL', workflow: 'txt2img' },
        resources: [
          rawAirResource({ baseModel: 'SDXL 1.0' }),
          { id: 999, model: { type: 'LORA' }, strength: 1 },
        ],
      },
      steps: [],
    } as never);

  it('surfaces the stored epoch as a self-contained resource with its name, air and workflowId', async () => {
    const [formatted] = await formatGenerationResponse2([storedWorkflow()]);

    const airId = rawAirResourceId(AIR);
    const epoch = formatted.metadata?.resources?.find((r) => r.id === airId);
    expect(epoch).toMatchObject({
      id: airId,
      name: 'my epoch',
      air: AIR,
      strength: 0.8,
      baseModel: 'SDXL 1.0',
      model: { id: airId, name: 'my epoch', type: 'LORA' },
    });
    // Remix needs the ownership proof to survive the round-trip.
    expect((epoch as { workflowId?: string } | undefined)?.workflowId).toBe(WORKFLOW_ID);
  });

  it('does not ask getResourceData to hydrate the synthetic negative id', async () => {
    vi.mocked(getResourceData).mockClear();

    await formatGenerationResponse2([storedWorkflow()]);

    const calls = vi.mocked(getResourceData).mock.calls;
    expect(calls).toHaveLength(1);
    expect((calls[0][0] as Array<{ id: number }>).map((r) => r.id)).toEqual([999]);
  });
});

// Not raw-AIR, but this is the suite that runs the real step builder. The client reads output uses
// from the workflow key saved at submit (`output-uses.ts`).
describe('createWorkflowStepsFromGraph — workflow key', () => {
  const build = (data: Record<string, unknown>) =>
    createWorkflowStepsFromGraph({
      data: {
        images: [
          {
            url: 'https://orchestration.civitai.com/v2/consumer/blobs/p.jpg',
            width: 1024,
            height: 1024,
          },
        ],
        quantity: 1,
        ...data,
      } as never,
      user: { id: USER_ID, isModerator: false },
      orchestratorToken: TOKEN,
    });

  it('saves the avatar workflow key', async () => {
    const { workflowMetadata } = await build({
      workflow: 'img2img:avatar',
      avatarStyle: 'art-nouveau',
      avatarReference: 'mara',
      model: { id: nanoBananaVersionIds.v2, model: { type: 'Checkpoint' } },
    });
    expect(workflowMetadata).toMatchObject({ params: { workflow: 'img2img:avatar' } });
  });
});

describe('read path: formatGenerationResponse2 weights the hydrated resources', () => {
  const lora = (id: number, strengthDefault: number) =>
    ({
      id,
      name: `lora-${id}`,
      baseModel: 'SDXL 1.0',
      canGenerate: true,
      hasAccess: true,
      trainedWords: [],
      settings: { strength: { min: -1, max: 2, default: strengthDefault } },
      model: { id: id * 10, name: `M${id}`, type: 'LORA' },
      air: `urn:air:sdxl:lora:civitai:${id * 10}@${id}`,
    } as never);

  it('keeps the stored weight and falls back to the version default', async () => {
    vi.mocked(getResourceData).mockResolvedValueOnce([lora(701, 0.9), lora(702, 0.6)]);
    const [formatted] = await formatGenerationResponse2([
      {
        id: 'wf-read-2',
        status: 'succeeded',
        createdAt: new Date().toISOString(),
        metadata: {
          params: { prompt: 'test', ecosystem: 'SDXL', workflow: 'txt2img' },
          resources: [
            { id: 701, model: { type: 'LORA' }, strength: 0.4 },
            { id: 702, model: { type: 'LORA' } },
          ],
        },
        steps: [],
      } as never,
    ]);
    const weights = Object.fromEntries(
      (formatted.metadata?.resources ?? []).map((r) => [r.id, r.strength])
    );
    expect(weights).toEqual({ 701: 0.4, 702: 0.6 });
  });
  it('weights resources stored on the step the same way', async () => {
    vi.mocked(getResourceData).mockResolvedValueOnce([lora(701, 0.9), lora(702, 0.6)]);
    const [formatted] = await formatGenerationResponse2([
      {
        id: 'wf-read-3',
        status: 'succeeded',
        createdAt: new Date().toISOString(),
        metadata: {},
        steps: [
          {
            $type: 'textToImage',
            name: '$0',
            status: 'succeeded',
            input: {},
            output: {},
            metadata: {
              params: { prompt: 'test', ecosystem: 'SDXL', workflow: 'txt2img' },
              resources: [
                { id: 701, model: { type: 'LORA' }, strength: 0.4 },
                { id: 702, model: { type: 'LORA' } },
              ],
            },
          },
        ],
      } as never,
    ]);
    const weights = Object.fromEntries(
      (formatted.steps[0]?.metadata?.resources ?? []).map((r) => [r.id, r.strength])
    );
    expect(weights).toEqual({ 701: 0.4, 702: 0.6 });
  });
});
