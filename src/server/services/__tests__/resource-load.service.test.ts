import { describe, expect, it, vi, beforeEach } from 'vitest';
import type * as Models from '~/server/services/orchestrator/models';
import type * as Workflows from '~/server/services/orchestrator/workflows';
import type * as AssertOwner from '~/server/services/orchestrator/assert-workflow-owner';

const MEMBER = { next: true, member: true };

const queryResources = vi.fn();
const getModelClient = vi.fn();
const submitWorkflow = vi.fn();
const assertWorkflowOwner = vi.fn();

vi.mock('~/server/services/orchestrator/models', async (importOriginal) => ({
  ...(await importOriginal<typeof Models>()),
  getModelClient: (...args: unknown[]) => getModelClient(...args),
  queryResourcesClient: (...args: unknown[]) => queryResources(...args),
}));
vi.mock('~/server/services/orchestrator/workflows', async (importOriginal) => ({
  ...(await importOriginal<typeof Workflows>()),
  submitWorkflow: (...args: unknown[]) => submitWorkflow(...args),
}));
vi.mock('~/server/services/orchestrator/assert-workflow-owner', async (importOriginal) => ({
  ...(await importOriginal<typeof AssertOwner>()),
  assertWorkflowOwner: (...args: unknown[]) => assertWorkflowOwner(...args),
}));

import { Air } from '@civitai/orchestration-client';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import {
  estimateResourceLoad,
  getResourceLoadQueue,
  getResourceLoadState,
  submitResourceLoad,
} from '~/server/services/resource-load.service';
import { bustResourceResidency, getResidency } from '~/server/services/resource-residency.service';

const version = {
  id: 501,
  name: 'v1',
  baseModel: 'SDXL 1.0',
  flags: 0,
  model: { id: 42, name: 'Test Model', type: 'LORA' },
  files: [{ type: 'Model', scannedAt: new Date(), metadata: { format: 'SafeTensor' } }],
};

/** The SafeTensor rule is checkpoint-scoped, so format cases need a checkpoint, not the LoRA above. */
const checkpointVersion = { ...version, model: { ...version.model, type: 'Checkpoint' } };

const externalVersion = { ...version, usageControl: 'ExternalGeneration' };

const versionAir = 'urn:air:sdxl:lora:civitai:42@501';

/** The global `@civitai/orchestration-client` stub returns `''` from `Air.stringify`; the lookup needs a real one. */
function installAirCodec() {
  const air = Air as unknown as Record<string, unknown>;
  air.stringify = ({ ecosystem, type, source, id, version }: Record<string, string>) =>
    `urn:air:${ecosystem}:${type}:${source}:${id}@${version}`;
}

function orchestratorReturns(availability: unknown, size = 1024) {
  getModelClient.mockResolvedValue({ data: { air: versionAir, size, availability } });
}

beforeEach(() => {
  vi.clearAllMocks();
  installAirCodec();
  dbMock.dbRead.modelVersion.findMany.mockResolvedValue([version]);
  // Covered under both rules. A fixture that sets only `audience` refuses every model-locked
  // checkpoint.
  dbMock.dbRead.$queryRaw.mockResolvedValue([{ modelVersionId: 501, audience: true, live: true }]);
  // A cache miss that wins the stampede lock; losing it makes fetchThroughCache sleep and retry.
  redisMock.redis.setNxKeepTtlWithEx.mockResolvedValue(true);
});

describe('getResourceLoadState', () => {
  it('asks the orchestrator for the AIR built from the version and its primary file', async () => {
    orchestratorReturns({ status: 'available', workers: 2 });

    const [state] = await getResourceLoadState([501], MEMBER);

    expect(getModelClient).toHaveBeenCalledWith(expect.objectContaining({ air: versionAir }));
    expect(state).toMatchObject({ modelVersionId: 501, modelId: 42, air: versionAir, size: 1024 });
    expect(state.availability).toEqual({ status: 'available', workers: 2 });
  });

  it('answers `external` for an API model without asking the orchestrator at all', async () => {
    // Asked, the orchestrator would say `unavailable` — a download the user is told to wait for.
    dbMock.dbRead.modelVersion.findMany.mockResolvedValue([externalVersion]);
    orchestratorReturns({ status: 'unavailable' });

    const [state] = await getResourceLoadState([501], MEMBER);

    expect(state.availability).toEqual({ status: 'external' });
    expect(getModelClient).not.toHaveBeenCalled();
  });

  it('keeps queuePosition, which lives on `unavailable` and not on `loading`', async () => {
    orchestratorReturns({ status: 'unavailable', queuePosition: 7 });

    const [state] = await getResourceLoadState([501], MEMBER);

    expect(state.availability).toEqual({ status: 'unavailable', queuePosition: 7 });
  });

  it('reports a status this build does not know as `unknown` rather than guessing', async () => {
    orchestratorReturns({ status: 'evicting', someNewField: 1 });

    const [state] = await getResourceLoadState([501], MEMBER);

    expect(state.availability).toEqual({ status: 'unknown' });
  });

  it('reports `unknown` when the orchestrator returns no data at all', async () => {
    getModelClient.mockResolvedValue({ data: undefined, error: { status: 500 } });

    const [state] = await getResourceLoadState([501], MEMBER);

    expect(state.availability).toEqual({ status: 'unknown' });
  });

  it('reads the beta.105 `queued` shape, boosted ETA included', async () => {
    const queued = {
      status: 'queued',
      queuePosition: 3,
      lane: 'low',
      etaSeconds: 600,
      boostedEtaSeconds: 60,
    };
    orchestratorReturns(queued);

    const [state] = await getResourceLoadState([501], MEMBER);

    expect(state.availability).toEqual(queued);
  });
});

describe('getResidency', () => {
  const queued = { status: 'queued', queuePosition: 4, lane: 'normal', etaSeconds: 90 };

  it('returns each version once, with its parsed availability', async () => {
    orchestratorReturns(queued);

    const result = await getResidency({ modelVersionIds: [501, 501] });

    expect(result).toEqual([{ modelVersionId: 501, availability: queued, size: 1024 }]);
  });

  it('answers `external` for an API model, so the mark never says "Not loaded"', async () => {
    dbMock.dbRead.modelVersion.findMany.mockResolvedValue([externalVersion]);
    orchestratorReturns({ status: 'unavailable' });

    const [residency] = await getResidency({ modelVersionIds: [501] });

    expect(residency.availability).toEqual({ status: 'external' });
    expect(getModelClient).not.toHaveBeenCalled();
  });

  // The router leaves this open to every signed-in viewer on the strength of the cache, so the
  // per-version key and the cache hit are the properties that make it safe.
  it('reads one cache key per version', async () => {
    orchestratorReturns(queued);
    dbMock.dbRead.modelVersion.findMany.mockResolvedValue([version, { ...version, id: 502 }]);

    await getResidency({ modelVersionIds: [501, 502] });

    const readKeys = redisMock.redis.packed.mGet.mock.calls.flatMap(
      (call: unknown[]) => (call[0] as string[]) ?? []
    );
    expect(readKeys).toEqual(
      expect.arrayContaining([expect.stringContaining(':501'), expect.stringContaining(':502')])
    );
  });

  it('does not ask the orchestrator for a version already cached', async () => {
    redisMock.redis.packed.mGet.mockResolvedValue([
      { modelVersionId: 501, availability: { status: 'available', workers: 2 } },
    ]);

    const result = await getResidency({ modelVersionIds: [501] });

    expect(getModelClient).not.toHaveBeenCalled();
    expect(result).toEqual([
      { modelVersionId: 501, availability: { status: 'available', workers: 2 } },
    ]);
  });
});

// A picked file is asked about under the AIR the generator loads it by, and only a file the user
// may pick is answered (docs/features/paid-model-loading.md, "The user's pick").
describe('getResidency for picked files', () => {
  const weights = (id: number, fp: string, visibility = 'Public') => ({
    id,
    type: 'Diffusion Model',
    visibility,
    replacedAt: null,
    scannedAt: new Date(),
    metadata: { format: 'SafeTensor', fp },
  });
  // bf16 (11) is the default under the serving order; int8 (12) is a choice; 13 is hidden.
  const krea = {
    id: 3373630,
    name: 'V4',
    baseModel: 'Krea 2',
    flags: 0,
    model: { id: 2735032, name: 'Krea model', type: 'Checkpoint' },
    files: [weights(11, 'bf16'), weights(12, 'int8'), weights(13, 'int4', 'Sensitive')],
  };

  beforeEach(() => {
    (Air as unknown as Record<string, unknown>).stringify = ({
      ecosystem,
      type,
      source,
      id,
      version,
      modelFileId,
    }: Record<string, string>) =>
      `urn:air:${ecosystem}:${type}:${source}:${id}@${version}${
        modelFileId ? `+${modelFileId}` : ''
      }`;
    dbMock.dbRead.modelVersion.findMany.mockResolvedValue([krea]);
    orchestratorReturns({ status: 'available', workers: 1 });
  });

  const askedAirs = () => getModelClient.mock.calls.map(([args]) => (args as { air: string }).air);

  it('asks about a non-default pick under its pinned AIR', async () => {
    dbMock.dbRead.modelFile.findMany.mockResolvedValue([{ id: 12, modelVersionId: 3373630 }]);

    const [entry] = await getResidency({ modelFileIds: [12] }, { live: true });

    expect(askedAirs()).toEqual([expect.stringMatching(/@3373630\+12$/)]);
    expect(entry).toMatchObject({ modelVersionId: 3373630, modelFileId: 12 });
  });

  it('asks about a pick of the default under the unpinned AIR the generator sends', async () => {
    dbMock.dbRead.modelFile.findMany.mockResolvedValue([{ id: 11, modelVersionId: 3373630 }]);

    await getResidency({ modelFileIds: [11] }, { live: true });

    expect(askedAirs()).toEqual([expect.stringMatching(/@3373630$/)]);
  });

  it("answers nothing for a file that is not one of its version's choices, as for one that does not exist", async () => {
    dbMock.dbRead.modelFile.findMany.mockResolvedValue([{ id: 13, modelVersionId: 3373630 }]);

    const result = await getResidency({ modelFileIds: [13] }, { live: true });

    expect(result).toEqual([]);
    expect(getModelClient).not.toHaveBeenCalled();
  });
});

describe('bustResourceResidency', () => {
  it('leaves a cached answer stale at once, so the next read refreshes it', async () => {
    redisMock.redis.packed.mGet.mockResolvedValue([
      { modelVersionId: 501, availability: { status: 'unavailable' }, cachedAt: new Date() },
    ]);

    await bustResourceResidency([501]);

    const [key, value] = redisMock.redis.packed.set.mock.calls.at(-1) as [
      string,
      { cachedAt: Date }
    ];
    expect(key).toMatch(/:501$/);
    // The default debounce would backdate it only 20s, leaving the old answer fresh for 10 more.
    expect(new Date(value.cachedAt).getTime()).toBeLessThanOrEqual(Date.now() - 30_000);
  });

  it('touches nothing for an empty list', async () => {
    await bustResourceResidency([]);

    expect(redisMock.redis.packed.mGet).not.toHaveBeenCalled();
  });
});

describe('getResourceLoadQueue', () => {
  it('drops rows whose AIR does not resolve to a model version on this site', async () => {
    queryResources.mockResolvedValue({
      data: {
        next: 'cursor-2',
        items: [
          {
            air: versionAir,
            size: 1024,
            availability: { status: 'loading', progress: 0.5, workers: 1 },
          },
          {
            air: 'urn:air:sdxl:lora:civitai:99@999',
            size: 2048,
            availability: { status: 'unavailable', queuePosition: 2 },
          },
          { air: 'not-an-air', size: 1, availability: { status: 'unavailable' } },
          // Integer version, but not civitai's: it must not resolve to version 501.
          {
            air: 'urn:air:sdxl:lora:orchestrator:blob@501',
            size: 1,
            availability: { status: 'unavailable' },
          },
        ],
      },
    });

    const result = await getResourceLoadQueue({ take: 50 });

    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({ modelVersionId: 501, modelName: 'Test Model' });
    expect(result.nextCursor).toBe('cursor-2');
  });
});

describe('the purchase path refuses before it submits', () => {
  it.each([
    ['unsupported', { status: 'unsupported' }],
    ['already resident', { status: 'available', workers: 3 }],
    ['unreadable', { status: 'who-knows' }],
  ])('refuses a %s resource without submitting', async (_label, availability) => {
    orchestratorReturns(availability);

    await expect(
      submitResourceLoad({ modelVersionId: 501, userId: 7, token: 'user-token', currencies: [] })
    ).rejects.toThrow();
    expect(submitWorkflow).not.toHaveBeenCalled();
  });

  it('refuses a resource the site cannot generate with, whatever the cluster says', async () => {
    orchestratorReturns({ status: 'unavailable', queuePosition: null });
    // The reshaped query returns a row per requested id and gates in JS, so the realistic uncovered
    // case is a row whose audience flag is false — not an absent row.
    dbMock.dbRead.$queryRaw.mockResolvedValue([
      { modelVersionId: 501, audience: false, live: true },
    ]);

    await expect(
      submitResourceLoad({ modelVersionId: 501, userId: 7, token: 'user-token', currencies: [] })
    ).rejects.toThrow(/cannot be generated with/);
    expect(submitWorkflow).not.toHaveBeenCalled();
  });

  it('refuses a resource with no weight file — an external API model', async () => {
    orchestratorReturns({ status: 'unavailable', queuePosition: null });
    dbMock.dbRead.modelVersion.findMany.mockResolvedValue([
      {
        ...version,
        // What the 36 mislabelled API versions carried: an archive, not weights.
        files: [{ type: 'Training Data', scannedAt: new Date(), metadata: { format: 'Other' } }],
      },
    ]);

    await expect(
      submitResourceLoad({ modelVersionId: 501, userId: 7, token: 'user-token', currencies: [] })
    ).rejects.toThrow(/no model file to load/);
    expect(submitWorkflow).not.toHaveBeenCalled();
  });

  it('refuses an unscanned file — scanning is what makes a weight servable', async () => {
    orchestratorReturns({ status: 'unavailable', queuePosition: null });
    dbMock.dbRead.modelVersion.findMany.mockResolvedValue([
      {
        ...version,
        files: [{ type: 'Model', scannedAt: null, metadata: { format: 'SafeTensor' } }],
      },
    ]);

    await expect(
      submitResourceLoad({ modelVersionId: 501, userId: 7, token: 'user-token', currencies: [] })
    ).rejects.toThrow(/no model file to load/);
    expect(submitWorkflow).not.toHaveBeenCalled();
  });

  // The loader serves SafeTensor only. These are the formats an earlier deny-list
  // (`not Core ML, not ONNX`) let through, so each one fails on a revert to that shape.
  it.each([
    ['PickleTensor', 'the historical .ckpt/.pt format'],
    ['GGUF', 'quantised container'],
    ['Diffusers', 'multi-file HF layout'],
    ['Other', 'unlabelled'],
    ['pt', 'free-text value no enum defines'],
    [undefined, 'format never set'],
  ])('refuses a %s weight file — %s', async (format) => {
    orchestratorReturns({ status: 'unavailable', queuePosition: null });
    dbMock.dbRead.modelVersion.findMany.mockResolvedValue([
      {
        ...checkpointVersion,
        files: [{ type: 'Model', scannedAt: new Date(), metadata: format ? { format } : {} }],
      },
    ]);

    // Not the external-provider copy: these versions HAVE weights, just unservable ones.
    // Asserting the specific message is what stops the two reasons collapsing back into one.
    await expect(
      submitResourceLoad({ modelVersionId: 501, userId: 7, token: 'user-token', currencies: [] })
    ).rejects.toThrow(/only load SafeTensor files/);
    expect(submitWorkflow).not.toHaveBeenCalled();
  });

  it('reports the reason on the state, so a CTA can explain it before the user tries', async () => {
    orchestratorReturns({ status: 'unavailable', queuePosition: null });
    dbMock.dbRead.modelVersion.findMany.mockResolvedValue([
      {
        ...checkpointVersion,
        files: [{ type: 'Model', scannedAt: new Date(), metadata: { format: 'GGUF' } }],
      },
    ]);

    const [state] = await getResourceLoadState([501], MEMBER);
    expect(state.loadable).toBe(false);
    expect(state.unloadableReason).toBe('unsupported-format');
  });

  // The scoping the coverage view spends a paragraph on: applying the SafeTensor rule to every
  // type would refuse the PickleTensor embeddings and LoRAs the view deliberately keeps covered.
  it.each(['LORA', 'TextualInversion'])(
    'does not apply the SafeTensor rule to a %s',
    async (type) => {
      orchestratorReturns({ status: 'unavailable', queuePosition: null });
      dbMock.dbRead.modelVersion.findMany.mockResolvedValue([
        {
          ...version,
          model: { ...version.model, type },
          files: [{ type: 'Model', scannedAt: new Date(), metadata: { format: 'PickleTensor' } }],
        },
      ]);

      const [state] = await getResourceLoadState([501], MEMBER);
      expect(state.loadable).toBe(true);
      expect(state.unloadableReason).toBeUndefined();
    }
  );

  it('distinguishes an API model, which has no weights at all', async () => {
    orchestratorReturns({ status: 'unavailable', queuePosition: null });
    dbMock.dbRead.modelVersion.findMany.mockResolvedValue([
      {
        ...version,
        files: [{ type: 'Training Data', scannedAt: new Date(), metadata: { format: 'Other' } }],
      },
    ]);

    const [state] = await getResourceLoadState([501], MEMBER);
    expect(state.unloadableReason).toBe('no-weights');
  });

  it('accepts a version whose SafeTensor sits alongside unsupported formats', async () => {
    orchestratorReturns({ status: 'unavailable', queuePosition: null });
    dbMock.dbRead.modelVersion.findMany.mockResolvedValue([
      {
        ...version,
        files: [
          { type: 'Model', scannedAt: new Date(), metadata: { format: 'GGUF' } },
          { type: 'Model', scannedAt: new Date(), metadata: { format: 'SafeTensor' } },
        ],
      },
    ]);

    await submitResourceLoad({
      modelVersionId: 501,
      userId: 7,
      token: 'user-token',
      currencies: [],
    });
    expect(submitWorkflow).toHaveBeenCalled();
  });

  it('refuses a version that does not exist', async () => {
    dbMock.dbRead.modelVersion.findMany.mockResolvedValue([]);

    await expect(
      submitResourceLoad({ modelVersionId: 404, userId: 7, token: 'user-token', currencies: [] })
    ).rejects.toThrow();
    expect(submitWorkflow).not.toHaveBeenCalled();
  });
});

describe('submitResourceLoad', () => {
  beforeEach(() => {
    orchestratorReturns({ status: 'unavailable', queuePosition: null });
    submitWorkflow.mockResolvedValue({ id: '7-123', status: 'scheduled', cost: { total: 0 } });
  });

  it('submits a prepareResource step for the version AIR under the user token', async () => {
    await submitResourceLoad({
      modelVersionId: 501,
      userId: 7,
      token: 'user-token',
      currencies: [],
    });

    const [args] = submitWorkflow.mock.calls[0];
    expect(args.token).toBe('user-token');
    expect(args.query?.whatif).toBeUndefined();
    expect(args.body.steps).toEqual([
      { $type: 'prepareResource', name: 'prepare-resource', input: { resource: versionAir } },
    ]);
  });

  it('sends progress to the buyer, not to a model-version topic', async () => {
    // The payload carries workflowId, which the orchestrator names `<userId>-<timestamp>`. A group
    // broadcast would tell everyone watching the model version who paid for the load.
    await submitResourceLoad({
      modelVersionId: 501,
      userId: 7,
      token: 'user-token',
      currencies: [],
    });

    const [args] = submitWorkflow.mock.calls[0];
    const urls = (args.body.callbacks ?? []).map((c: { url: string }) => c.url);
    expect(urls.join(' ')).toContain('/users/7/signals/');
    expect(urls.join(' ')).not.toContain('/groups/');
  });

  it('checks who the orchestrator attributed the workflow to', async () => {
    await submitResourceLoad({
      modelVersionId: 501,
      userId: 7,
      token: 'user-token',
      currencies: [],
    });

    expect(assertWorkflowOwner).toHaveBeenCalledWith(
      expect.objectContaining({ id: '7-123' }),
      7,
      'user-token'
    );
  });

  it('propagates a mis-attribution instead of reporting a queued load', async () => {
    assertWorkflowOwner.mockRejectedValue(new Error('consumer mismatch'));

    await expect(
      submitResourceLoad({ modelVersionId: 501, userId: 7, token: 'user-token', currencies: [] })
    ).rejects.toThrow('consumer mismatch');
  });
});

describe('estimateResourceLoad', () => {
  beforeEach(() => {
    orchestratorReturns({ status: 'unavailable', queuePosition: null });
  });

  it('estimates side-effect-free, and reports an unpriced zero as unpriced', async () => {
    submitWorkflow.mockResolvedValue({ id: '7-123', cost: { total: 0 } });

    const result = await estimateResourceLoad({
      modelVersionId: 501,
      token: 'user-token',
      currencies: [],
    });

    expect(submitWorkflow.mock.calls[0][0].query).toEqual({ whatif: true });
    expect(result).toMatchObject({ cost: 0, priced: false });
  });

  it('reports a real quote as priced', async () => {
    submitWorkflow.mockResolvedValue({ id: '7-123', cost: { total: 250 } });

    const result = await estimateResourceLoad({
      modelVersionId: 501,
      token: 'user-token',
      currencies: [],
    });

    expect(result).toMatchObject({ cost: 250, priced: true });
  });
});

/**
 * The reshaped coverage query returns both answers and gates in JS, so which Set feeds which
 * argument is now a code decision rather than a SQL one. A locked ecosystem is the only shape that
 * can tell them apart — every other fixture here is a LoRA on SDXL, where `isGenerationEligible`
 * returns before it ever looks at `coveredLive`.
 */
describe('a model-locked ecosystem is held to the live rule', () => {
  const lockedCheckpoint = {
    ...version,
    baseModel: 'Qwen',
    model: { ...version.model, type: 'Checkpoint' },
  };

  beforeEach(() => {
    dbMock.dbRead.modelVersion.findMany.mockResolvedValue([lockedCheckpoint]);
  });

  it('refuses a community checkpoint the staged rule covers and the live rule does not', async () => {
    orchestratorReturns({ status: 'unavailable', queuePosition: null });
    dbMock.dbRead.$queryRaw.mockResolvedValue([
      { modelVersionId: 501, audience: true, live: false },
    ]);

    const [state] = await getResourceLoadState([501], MEMBER);
    expect(state.eligible).toBe(false);
  });

  it('keeps one the live rule covers — the ecosystem defaults ride on that column', async () => {
    orchestratorReturns({ status: 'unavailable', queuePosition: null });
    dbMock.dbRead.$queryRaw.mockResolvedValue([
      { modelVersionId: 501, audience: true, live: true },
    ]);

    const [state] = await getResourceLoadState([501], MEMBER);
    expect(state.eligible).toBe(true);
  });

  it('still reads the audience answer for a non-checkpoint on the same ecosystem', async () => {
    // `covered` has to stay wired to the audience Set: a locked ecosystem's LoRAs do run, so they
    // keep the staged expansion. Only `live: false` distinguishes this from the checkpoint above.
    dbMock.dbRead.modelVersion.findMany.mockResolvedValue([
      { ...lockedCheckpoint, model: { ...version.model, type: 'LORA' } },
    ]);
    orchestratorReturns({ status: 'unavailable', queuePosition: null });
    dbMock.dbRead.$queryRaw.mockResolvedValue([
      { modelVersionId: 501, audience: true, live: false },
    ]);

    const [state] = await getResourceLoadState([501], MEMBER);
    expect(state.eligible).toBe(true);
  });
});
