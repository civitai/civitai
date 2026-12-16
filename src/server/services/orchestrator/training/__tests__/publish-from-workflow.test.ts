import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * `createDraftModelFromWorkflow` builds the Draft chain for a Training-Studio run. The
 * page-level ownership gate lives in `from-orchestrator.tsx` (the workflow is fetched with
 * the CALLER'S orchestrator token; a foreign workflow 404s). What this suite pins is the
 * service-side half of that posture: the idempotency lookup is scoped to the caller's
 * userId — without it, user B publishing the same workflowId would be handed user A's
 * existing draft model ids — plus the mapping/refusal behaviors the wizard depends on.
 */

const {
  mockUpsertModel,
  mockUpsertModelVersion,
  mockCreateFile,
  mockGetToken,
  mockGetWorkflow,
  mockUpdateWorkflow,
  mockWithheld,
} = vi.hoisted(() => ({
  mockUpsertModel: vi.fn(),
  mockUpsertModelVersion: vi.fn(),
  mockCreateFile: vi.fn(),
  mockGetToken: vi.fn(),
  mockGetWorkflow: vi.fn(),
  mockUpdateWorkflow: vi.fn(),
  mockWithheld: vi.fn(),
}));

vi.mock('~/server/services/model.service', () => ({ upsertModel: mockUpsertModel }));
vi.mock('~/server/services/model-version.service', () => ({
  upsertModelVersion: mockUpsertModelVersion,
}));
vi.mock('~/server/services/model-file.service', () => ({ createFile: mockCreateFile }));
vi.mock('~/server/orchestrator/get-orchestrator-token', () => ({
  getOrchestratorToken: mockGetToken,
}));
vi.mock('~/server/services/orchestrator/training/studio-withheld', () => ({
  studioWithheldWorkflowIds: mockWithheld,
}));
vi.mock('~/server/services/orchestrator/workflows', () => ({
  getWorkflow: mockGetWorkflow,
  updateWorkflow: mockUpdateWorkflow,
}));

import type { TrainingStep, Workflow } from '@civitai/orchestration-client';
import { TRPCError } from '@trpc/server';
import type { SessionUser } from '~/types/session';
import {
  assertBaseModelPublishableBy,
  assertTrainingSourcePublishable,
  createDraftModelFromWorkflow,
  createDraftVersionFromWorkflow,
  getPublishRefusalReason,
  isTrainingNotApprovedRefusal,
  mapTrainingBaseModelToBaseModel,
  mapWorkflowToTrainingResultsV2,
  stampWorkflowDraftModel,
  stampWorkflowPublished,
} from '~/server/services/orchestrator/training/publish-from-workflow';
import { trainingModelInfo } from '~/utils/training';
import { trainingDetailsObj } from '~/server/schema/model-version.schema';
import { modelFileMetadataSchema } from '~/server/schema/model-file.schema';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { ModelStatus } from '~/shared/utils/prisma/enums';
const mockFindFirst = dbMock.dbWrite.model.findFirst;
/** The run-destination lookup's drafts linked on their model. */
const mockFindDrafts = dbMock.dbWrite.model.findMany;
/** The run-destination lookup's versions that name the run; every other version read gets `others`. */
const versionsNamingRun = (rows: unknown[], others: unknown[] = []) =>
  dbMock.dbWrite.modelVersion.findMany.mockImplementation((async (args: {
    where: { meta?: unknown };
  }) => (args.where.meta ? rows : others)) as never);

const USER = { id: 5 } as SessionUser;

function studioWorkflow(overrides: Partial<Record<string, unknown>> = {}): Workflow {
  return {
    id: 'wf-studio-1',
    createdAt: '2026-09-01T00:00:00.000Z',
    tags: ['training-studio'],
    metadata: { name: 'My Character', trigger: 'mychar' },
    steps: [
      {
        $type: 'training',
        startedAt: '2026-09-01T00:05:00.000Z',
        completedAt: '2026-09-01T01:00:00.000Z',
        input: {
          ecosystem: 'sdxl',
          epochs: 3,
          steps: 2000,
          samples: { prompts: ['a photo of mychar', 'mychar at the beach'] },
        },
        output: {
          moderationStatus: 'approved',
          epochs: [
            { epochNumber: 1, model: { url: 'https://blobs/epoch-1', available: true } },
            { epochNumber: 2, model: { url: 'https://blobs/epoch-2', available: false } },
            { epochNumber: 3, model: { url: 'https://blobs/epoch-3', available: true } },
          ],
        },
      },
    ],
    ...overrides,
  } as unknown as Workflow;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockWithheld.mockResolvedValue([]);
  mockFindFirst.mockResolvedValue(null);
  mockFindDrafts.mockResolvedValue([]);
  mockUpsertModel.mockResolvedValue({ id: 100 });
  mockUpsertModelVersion.mockResolvedValue({ id: 200 });
  mockCreateFile.mockResolvedValue({ id: 300 });
});

describe('mapTrainingBaseModelToBaseModel', () => {
  it('resolves an exact AIR match ahead of everything else', () => {
    const [key, info] = Object.entries(trainingModelInfo).find(([, i]) => i.air)!;
    const wf = studioWorkflow({
      steps: [{ $type: 'training', input: { model: info.air, ecosystem: 'not-a-real-eco' } }],
    });
    const mapped = mapTrainingBaseModelToBaseModel(wf);
    expect(mapped.trainingKey).toBe(key);
    expect(mapped.baseModel).toBe(info.baseModel);
  });

  it("publishes a keep-training continuation under its pinned base, not the ecosystem's first", () => {
    const continuation = (pin: Record<string, unknown>) =>
      studioWorkflow({
        steps: [
          {
            $type: 'training',
            input: {
              engine: 'ai-toolkit',
              ecosystem: 'sdxl',
              continueFrom: 'urn:air:sdxl:lora:orchestrator:blob@abc',
              ...pin,
            },
          },
        ],
      });
    expect(
      mapTrainingBaseModelToBaseModel(continuation({ model: trainingModelInfo.illustrious.air }))
        .baseModel
    ).toBe('Illustrious');
    expect(
      mapTrainingBaseModelToBaseModel(continuation({ model: trainingModelInfo.pony.air })).baseModel
    ).toBe('Pony');
    // Without the pin the sdxl ecosystem resolves to its first entry: why the continuation carries it.
    expect(mapTrainingBaseModelToBaseModel(continuation({})).baseModel).toBe('SDXL 1.0');
  });

  it('resolves an AI-Toolkit ecosystem + variant to the variant-matched entry', () => {
    const entries = Object.entries(trainingModelInfo).filter(
      ([, i]) => i.aiToolkit?.ecosystem === 'wan'
    );
    const v22 = entries.find(([, i]) => i.aiToolkit?.modelVariant === '2.2');
    expect(v22).toBeDefined();
    const wf = studioWorkflow({
      steps: [{ $type: 'training', input: { ecosystem: 'wan', modelVariant: '2.2' } }],
    });
    expect(mapTrainingBaseModelToBaseModel(wf).trainingKey).toBe(v22![0]);
  });

  it('falls back to an ecosystem-only match when the variant is unknown', () => {
    const wf = studioWorkflow({
      steps: [{ $type: 'training', input: { ecosystem: 'wan', modelVariant: 'no-such-variant' } }],
    });
    expect(mapTrainingBaseModelToBaseModel(wf).info.aiToolkit?.ecosystem).toBe('wan');
  });

  // The exact step inputs Training Studio submits for its Studio-only bases.
  it.each([
    [
      'urn:air:mossimage:checkpoint:civitai:3005406@3409868',
      'mossImage',
      'base',
      'mossimage_base',
      'MOSS Image',
    ],
    [
      'urn:air:mossimage:checkpoint:civitai:3005406@3409867',
      'mossImage',
      'sft',
      'mossimage_sft',
      'MOSS Image',
    ],
    [
      'urn:air:flux3klein:checkpoint:civitai:3003556@3407485',
      'flux3klein',
      undefined,
      'flux3klein',
      'Flux.3 Klein-base',
    ],
  ])('resolves a Training Studio run on %s', (model, ecosystem, modelVariant, key, baseModel) => {
    const wf = studioWorkflow({
      steps: [
        { $type: 'training', input: { engine: 'ai-toolkit', model, ecosystem, modelVariant } },
      ],
    });
    const mapped = mapTrainingBaseModelToBaseModel(wf);
    expect(mapped.trainingKey).toBe(key);
    expect(mapped.baseModel).toBe(baseModel);
  });

  // NoobAI's two official checkpoints, as Training Studio submits them on each engine.
  it.each([
    ['urn:air:sdxl:checkpoint:civitai:833294@1190596', 'kohya', 'noobai_vpred'],
    ['urn:air:sdxl:checkpoint:civitai:833294@1116447', 'kohya', 'noobai_eps'],
    ['urn:air:sdxl:checkpoint:civitai:833294@1116447', 'ai-toolkit', 'noobai_eps'],
  ])('publishes a Training Studio run on %s (%s) as NoobAI', (model, engine, key) => {
    const input = engine === 'kohya' ? { engine, model } : { engine, model, ecosystem: 'sdxl' };
    const wf = studioWorkflow({ steps: [{ $type: 'training', input }] });
    const mapped = mapTrainingBaseModelToBaseModel(wf);
    expect(mapped.trainingKey).toBe(key);
    expect(mapped.baseModel).toBe('NoobAI');
  });

  it('throws for a base outside trainingModelInfo instead of writing a malformed version', () => {
    const wf = studioWorkflow({
      steps: [{ $type: 'training', input: { ecosystem: 'not-a-real-eco' } }],
    });
    expect(() => mapTrainingBaseModelToBaseModel(wf)).toThrow(/no longer be published/);
  });
});

describe('mapWorkflowToTrainingResultsV2', () => {
  it('maps a training step, dropping epochs whose blob is unavailable', () => {
    const results = mapWorkflowToTrainingResultsV2(studioWorkflow());
    expect(results.workflowId).toBe('wf-studio-1');
    expect(results.epochs.map((e) => e.epochNumber)).toEqual([1, 3]);
    expect(results.epochs[1].modelUrl).toBe('https://blobs/epoch-3');
    expect(results.sampleImagesPrompts).toEqual(['a photo of mychar', 'mychar at the beach']);
  });

  it('keeps a missing sample in its slot so sample N stays prompt N', () => {
    const results = mapWorkflowToTrainingResultsV2(
      studioWorkflow({
        steps: [
          {
            $type: 'training',
            input: { samples: { prompts: ['a', 'b', 'c'] } },
            output: {
              epochs: [
                {
                  epochNumber: 1,
                  model: { url: 'https://blobs/epoch-1', available: true },
                  samples: [
                    { url: null },
                    { url: 'https://blobs/s-1-2', available: true },
                    { url: 'https://blobs/s-1-3', available: false },
                  ],
                },
              ],
            },
          },
        ],
      })
    );

    expect(results.epochs[0].sampleImages).toEqual(['', 'https://blobs/s-1-2', '']);
    // The write gate a client round-trip goes through must accept the placeholders.
    expect(() => modelFileMetadataSchema.parse({ trainingResults: results })).not.toThrow();
  });

  it('keeps an empty legacy sample in its slot', () => {
    const results = mapWorkflowToTrainingResultsV2({
      id: 'wf-legacy-gap',
      steps: [
        {
          $type: 'imageResourceTraining',
          output: {
            sampleImagesPrompts: ['a', 'b'],
            epochs: [
              {
                epochNumber: 1,
                blobUrl: 'https://blobs/l-1',
                sampleImages: ['', 'https://blobs/l-1-b'],
              },
            ],
          },
        },
      ],
    } as unknown as Workflow);

    expect(results.epochs[0].sampleImages).toEqual(['', 'https://blobs/l-1-b']);
  });

  it('maps a legacy imageResourceTraining step off blobUrl/blobSize', () => {
    const wf = studioWorkflow({
      steps: [
        {
          $type: 'imageResourceTraining',
          output: {
            sampleImagesPrompts: ['legacy prompt'],
            epochs: [
              { epochNumber: 1, blobUrl: 'https://blobs/legacy-1', blobSize: 42, sampleImages: [] },
            ],
          },
        },
      ],
    });
    const results = mapWorkflowToTrainingResultsV2(wf);
    expect(results.epochs).toEqual([
      { epochNumber: 1, modelUrl: 'https://blobs/legacy-1', modelSize: 42, sampleImages: [] },
    ]);
    expect(results.sampleImagesPrompts).toEqual(['legacy prompt']);
  });
});

describe('createDraftModelFromWorkflow', () => {
  it.each([
    ['an existing draft', { id: 77, modelVersions: [{ id: 88 }] }],
    ['no draft yet', null],
  ])('refuses a run the main app withholds, with %s', async (_label, existing) => {
    mockWithheld.mockResolvedValue(['wf-studio-1']);
    mockFindDrafts.mockResolvedValue((existing ? [existing] : []) as never);
    await expect(
      createDraftModelFromWorkflow({
        user: USER,
        workflow: studioWorkflow(),
        selectedEpochNumber: 3,
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockWithheld).toHaveBeenCalledWith(USER.id, ['wf-studio-1'], { lockedOnly: false });
    expect(mockUpsertModel).not.toHaveBeenCalled();
  });

  it('lets a moderator through a taken-down or deleted run, asking only about the lock', async () => {
    mockWithheld.mockResolvedValue([]);
    mockFindDrafts.mockResolvedValue([{ id: 77, modelVersions: [{ id: 88 }] }] as never);
    const result = await createDraftModelFromWorkflow({
      user: { ...USER, isModerator: true } as SessionUser,
      workflow: studioWorkflow(),
      selectedEpochNumber: 3,
    });
    expect(result.selectedEpoch?.modelUrl).toBe('https://blobs/epoch-3');
    expect(mockWithheld).toHaveBeenCalledWith(USER.id, ['wf-studio-1'], { lockedOnly: true });
  });

  it('refuses a moderator a run whose version is weights-locked', async () => {
    // docs/features/weights-lock.md: the lock refuses before any moderator exception; a moderator's
    // only exemption on a locked version is a moderation remedy (takedown, delete).
    mockWithheld.mockResolvedValue(['wf-studio-1']);
    await expect(
      createDraftModelFromWorkflow({
        user: { ...USER, isModerator: true } as SessionUser,
        workflow: studioWorkflow(),
        selectedEpochNumber: 3,
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockUpsertModel).not.toHaveBeenCalled();
  });

  it('cuts a run name over 150 characters to 150 instead of failing the publish', async () => {
    await createDraftModelFromWorkflow({
      user: USER,
      workflow: studioWorkflow({ metadata: { name: 'x'.repeat(180), trigger: 'mychar' } }),
      selectedEpochNumber: 1,
    });
    expect(mockUpsertModel.mock.calls[0][0].name).toBe('x'.repeat(150));
  });

  it('scopes the idempotency lookup to the caller — the where clause carries userId + workflowId', async () => {
    await createDraftModelFromWorkflow({
      user: USER,
      workflow: studioWorkflow(),
      selectedEpochNumber: 3,
    });
    expect(mockFindDrafts).toHaveBeenCalledTimes(1);
    const where = mockFindDrafts.mock.calls[0][0].where;
    expect(where.userId).toBe(USER.id);
    expect(where.meta).toEqual({ path: ['trainingStudioWorkflowId'], equals: 'wf-studio-1' });
  });

  it('returns the existing draft ids without creating anything', async () => {
    mockFindDrafts.mockResolvedValue([{ id: 77, modelVersions: [{ id: 88 }] }] as never);
    const result = await createDraftModelFromWorkflow({
      user: USER,
      workflow: studioWorkflow(),
      selectedEpochNumber: 3,
    });
    expect(result).toEqual({
      modelId: 77,
      modelVersionId: 88,
      target: 'new-model',
      selectedEpoch: expect.objectContaining({
        epochNumber: 3,
        modelUrl: 'https://blobs/epoch-3',
      }),
    });
    expect(mockUpsertModel).not.toHaveBeenCalled();
    expect(mockUpsertModelVersion).not.toHaveBeenCalled();
    expect(mockCreateFile).not.toHaveBeenCalled();
  });

  // Decision: the owner deleting the draft and pressing Publish again must start over, not reopen
  // the deleted model; a moderator's delete (or one with no recorded actor) must not be routed
  // around that way. Don't drop the filter or the newest-first pick to make "returns the existing
  // draft" simpler.
  describe('drafts for the run that were deleted or restored', () => {
    type Row = { id: number; status: ModelStatus; deletedBy: number | null };
    type Clause = { status?: { not: ModelStatus }; deletedBy?: { not: number } | null };
    type Args = { where: { OR?: Clause[] } };
    // SQL's rules, not JS's: `deletedBy <> x` is not true for a NULL deletedBy.
    const passes = (r: Row, c: Clause) =>
      c.status
        ? r.status !== c.status.not
        : c.deletedBy === null
        ? r.deletedBy === null
        : r.deletedBy !== null && r.deletedBy !== c.deletedBy?.not;
    const draftsAre = (rows: Row[]) =>
      mockFindDrafts.mockImplementation((async ({ where }: Args) =>
        rows
          .filter((r) => !where.OR || where.OR.some((c) => passes(r, c)))
          .map((r) => ({ id: r.id, modelVersions: [{ id: r.id + 1 }] }))) as never);
    const publish = () =>
      createDraftModelFromWorkflow({
        user: USER,
        workflow: studioWorkflow(),
        selectedEpochNumber: 1,
      });

    it('creates a fresh draft when the owner deleted the only one', async () => {
      draftsAre([{ id: 77, status: ModelStatus.Deleted, deletedBy: USER.id }]);
      expect((await publish()).modelId).toBe(100);
      expect(mockUpsertModel).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['a moderator', 999],
      ['no recorded actor', null],
    ])('does not make a fresh draft past a delete by %s', async (_label, deletedBy) => {
      draftsAre([{ id: 77, status: ModelStatus.Deleted, deletedBy }]);
      expect((await publish()).modelId).toBe(77);
      expect(mockUpsertModel).not.toHaveBeenCalled();
    });

    it('follows the newest draft when a restored one and its replacement both exist', async () => {
      // Newest in the middle, so neither the first nor the last row passes for it.
      draftsAre([
        { id: 77, status: ModelStatus.Draft, deletedBy: null },
        { id: 95, status: ModelStatus.Draft, deletedBy: null },
        { id: 90, status: ModelStatus.Draft, deletedBy: null },
      ]);
      expect((await publish()).modelId).toBe(95);
    });
  });

  it('re-entry on an existing draft whose blobs expired resolves the ids with a null epoch instead of throwing', async () => {
    mockFindDrafts.mockResolvedValue([{ id: 77, modelVersions: [{ id: 88 }] }] as never);
    const wf = studioWorkflow({
      steps: [
        {
          $type: 'training',
          input: { ecosystem: 'sdxl' },
          output: { moderationStatus: 'approved', epochs: [] },
        },
      ],
    });
    const result = await createDraftModelFromWorkflow({
      user: USER,
      workflow: wf,
      selectedEpochNumber: 3,
    });
    expect(result).toEqual({
      modelId: 77,
      modelVersionId: 88,
      target: 'new-model',
      selectedEpoch: null,
    });
  });

  it('refuses a run with no downloadable checkpoint before any write', async () => {
    const wf = studioWorkflow({
      steps: [
        {
          $type: 'training',
          input: { ecosystem: 'sdxl' },
          output: { moderationStatus: 'approved', epochs: [] },
        },
      ],
    });
    await expect(
      createDraftModelFromWorkflow({ user: USER, workflow: wf, selectedEpochNumber: 1 })
    ).rejects.toThrow(/no downloadable checkpoint/);
    expect(mockUpsertModel).not.toHaveBeenCalled();
    expect(mockCreateFile).not.toHaveBeenCalled();
  });

  it('creates the Draft chain stamped with the workflow id, off the selected epoch', async () => {
    const result = await createDraftModelFromWorkflow({
      user: USER,
      workflow: studioWorkflow(),
      selectedEpochNumber: 1,
    });
    expect(result).toEqual({
      modelId: 100,
      modelVersionId: 200,
      target: 'new-model',
      selectedEpoch: expect.objectContaining({
        epochNumber: 1,
        modelUrl: 'https://blobs/epoch-1',
      }),
    });

    const model = mockUpsertModel.mock.calls[0][0];
    expect(model).toMatchObject({
      name: 'My Character',
      status: 'Draft',
      uploadType: 'Trained',
      userId: USER.id,
      serverMeta: {
        trainingStudioWorkflowId: 'wf-studio-1',
        trainingStudioModerationApproved: true,
      },
    });

    const version = mockUpsertModelVersion.mock.calls[0][0];
    expect(version).toMatchObject({
      modelId: 100,
      status: 'Draft',
      trainedWords: ['mychar'],
    });
    expect(version.trainingDetails.params.ecosystem).toBe('sdxl');

    const file = mockCreateFile.mock.calls[0][0];
    expect(file.modelVersionId).toBe(200);
    expect(file.type).toBe('Training Data');
    expect(file.visibility).toBe('Private');
    expect(file.metadata.selectedEpochUrl).toBe('https://blobs/epoch-1');
    expect(file.metadata.trainingResults.epochs).toHaveLength(2);
  });

  it("records the run's hyperparameters in trainingDetails, defaulting or dropping any the schema rejects", async () => {
    const workflow = studioWorkflow();
    Object.assign((workflow.steps![0] as TrainingStep).input, {
      batchSize: 0,
      numRepeats: 4,
      resolution: 1024,
      lr: 0.0004,
      textEncoderLr: 0.00005,
      trainTextEncoder: true,
      lrScheduler: 'cosine',
      optimizerType: 'not-an-optimizer',
      networkDim: 16,
      networkAlpha: 8,
      noiseOffset: 0.1,
      flipAugmentation: true,
      keepTokens: 1,
      shuffleTokens: true,
      continueFrom: 'urn:air:sdxl:lora:civitai:1@2',
    });
    await createDraftModelFromWorkflow({ user: USER, workflow, selectedEpochNumber: 1 });

    const { trainingDetails } = mockUpsertModelVersion.mock.calls[0][0];
    expect(trainingDetails.params).toMatchObject({
      steps: 2000,
      epochs: 3,
      numRepeats: 4,
      resolution: 1024,
      lr: 0.0004,
      textEncoderLr: 0.00005,
      trainTextEncoder: true,
      lrScheduler: 'cosine',
      optimizerType: 'adamw',
      networkDim: 16,
      networkAlpha: 8,
      noiseOffset: 0.1,
      flipAugmentation: true,
      keepTokens: 1,
      shuffleTokens: true,
      minSnrGamma: null,
    });
    expect(trainingDetails.params).not.toHaveProperty('batchSize');
    expect(trainingDetails.params).not.toHaveProperty('continueFrom');
    expect(trainingDetailsObj.safeParse(trainingDetails).success).toBe(true);
  });

  // The placeholder's url is an orchestrator blob the scanner can't resolve; left exists=null,
  // the scan fallback job submits it and only tombstones it after a failed pre-flight. Stamping
  // virusScanResult Success instead would be a fake scan result, so the fix is exists=false.
  it('takes the Training Data placeholder out of the scan queue without faking a scan', async () => {
    await createDraftModelFromWorkflow({
      user: USER,
      workflow: studioWorkflow(),
      selectedEpochNumber: 1,
    });

    expect(dbMock.dbWrite.modelFile.update).toHaveBeenCalledTimes(1);
    expect(dbMock.dbWrite.modelFile.update).toHaveBeenCalledWith({
      where: { id: 300 },
      data: { exists: false },
    });
  });

  it("carries the run's LoRA type as the category tag and trainingDetails.type", async () => {
    await createDraftModelFromWorkflow({
      user: USER,
      workflow: studioWorkflow({ metadata: { name: 'My Style', loraType: 'style' } }),
      selectedEpochNumber: 1,
    });
    expect(mockUpsertModel.mock.calls[0][0].tagsOnModels).toEqual([
      { name: 'style', isCategory: true },
    ]);
    expect(mockUpsertModelVersion.mock.calls[0][0].trainingDetails.type).toBe('Style');
  });

  it.each([undefined, 'foo'])('leaves the category unset for LoRA type %s', async (loraType) => {
    await createDraftModelFromWorkflow({
      user: USER,
      workflow: studioWorkflow({ metadata: { name: 'Run', loraType } }),
      selectedEpochNumber: 1,
    });
    expect(mockUpsertModel.mock.calls[0][0].tagsOnModels).toBeUndefined();
    expect(mockUpsertModelVersion.mock.calls[0][0].trainingDetails.type).toBe('Character');
  });

  it('writes a published base model for an ACE-Step run', async () => {
    const base = studioWorkflow() as unknown as { steps: { input: Record<string, unknown> }[] };
    base.steps[0].input = { ...base.steps[0].input, ecosystem: 'ace_step_15' };
    await createDraftModelFromWorkflow({
      user: USER,
      workflow: base as unknown as Workflow,
      selectedEpochNumber: 1,
    });
    expect(mockUpsertModelVersion.mock.calls[0][0].baseModel).toBe('ACE Audio');
  });

  it('writes a NoobAI Eps version whose trainingDetails base the schema accepts', async () => {
    const base = studioWorkflow() as unknown as { steps: { input: Record<string, unknown> }[] };
    base.steps[0].input = {
      ...base.steps[0].input,
      ecosystem: 'sdxl',
      model: 'urn:air:sdxl:checkpoint:civitai:833294@1116447',
    };
    await createDraftModelFromWorkflow({
      user: USER,
      workflow: base as unknown as Workflow,
      selectedEpochNumber: 1,
    });
    const version = mockUpsertModelVersion.mock.calls[0][0];
    expect(version.baseModel).toBe('NoobAI');
    const { baseModel, baseModelType } = version.trainingDetails;
    expect(
      trainingDetailsObj
        .pick({ baseModel: true, baseModelType: true })
        .parse({ baseModel, baseModelType })
    ).toEqual({ baseModel: 'noobai_eps', baseModelType: 'sdxl' });
  });

  it('writes a MOSS Image version whose trainingDetails base the schema accepts', async () => {
    const base = studioWorkflow() as unknown as { steps: { input: Record<string, unknown> }[] };
    base.steps[0].input = {
      ...base.steps[0].input,
      ecosystem: 'mossImage',
      modelVariant: 'base',
      model: 'urn:air:mossimage:checkpoint:civitai:3005406@3409868',
    };
    await createDraftModelFromWorkflow({
      user: USER,
      workflow: base as unknown as Workflow,
      selectedEpochNumber: 1,
    });
    const version = mockUpsertModelVersion.mock.calls[0][0];
    expect(version.baseModel).toBe('MOSS Image');
    const { baseModel, baseModelType } = version.trainingDetails;
    expect(
      trainingDetailsObj
        .pick({ baseModel: true, baseModelType: true })
        .parse({ baseModel, baseModelType })
    ).toEqual({ baseModel: 'mossimage_base', baseModelType: 'mossimage' });
  });

  it('falls back to the last available epoch when the selected number has no blob', async () => {
    await createDraftModelFromWorkflow({
      user: USER,
      workflow: studioWorkflow(),
      selectedEpochNumber: 99,
    });
    expect(mockCreateFile.mock.calls[0][0].metadata.selectedEpochUrl).toBe('https://blobs/epoch-3');
  });
});

/** A finished studio run whose training step reports `moderationStatus` (or none, when undefined). */
function runWithModeration(moderationStatus: string | undefined, stepType = 'training'): Workflow {
  const [, info] = Object.entries(trainingModelInfo).find(([, i]) => i.air)!;
  const output =
    stepType === 'training'
      ? {
          epochs: [{ epochNumber: 1, model: { url: 'https://blobs/epoch-1', available: true } }],
        }
      : { sampleImagesPrompts: [], epochs: [{ epochNumber: 1, blobUrl: 'https://blobs/l-1' }] };
  return studioWorkflow({
    steps: [
      {
        $type: stepType,
        input: { model: info.air, ecosystem: 'sdxl' },
        output: moderationStatus === undefined ? output : { ...output, moderationStatus },
      },
    ],
  });
}

const NOT_APPROVED = /dataset has not been approved/;
const REFUSED_STATUSES = ['evaluating', 'underReview', 'rejected'];

describe('training moderation gate — createDraftModelFromWorkflow', () => {
  it.each(['training', 'imageResourceTraining'])(
    'materializes an approved %s run',
    async (stepType) => {
      const result = await createDraftModelFromWorkflow({
        user: USER,
        workflow: runWithModeration('approved', stepType),
        selectedEpochNumber: 1,
      });
      expect(result.modelId).toBe(100);
      expect(mockCreateFile).toHaveBeenCalledTimes(1);
    }
  );

  describe.each(['training', 'imageResourceTraining'])('%s step', (stepType) => {
    it.each(REFUSED_STATUSES)(
      'refuses a run whose moderation status is %s, before any read or write',
      async (status) => {
        await expect(
          createDraftModelFromWorkflow({
            user: USER,
            workflow: runWithModeration(status, stepType),
            selectedEpochNumber: 1,
          })
        ).rejects.toThrow(NOT_APPROVED);
        expect(mockFindDrafts).not.toHaveBeenCalled();
        expect(mockUpsertModel).not.toHaveBeenCalled();
        expect(mockUpsertModelVersion).not.toHaveBeenCalled();
        expect(mockCreateFile).not.toHaveBeenCalled();
      }
    );

    it('refuses a run that reports no moderation status', async () => {
      await expect(
        createDraftModelFromWorkflow({
          user: USER,
          workflow: runWithModeration(undefined, stepType),
          selectedEpochNumber: 1,
        })
      ).rejects.toThrow(NOT_APPROVED);
      expect(mockUpsertModel).not.toHaveBeenCalled();
      expect(mockCreateFile).not.toHaveBeenCalled();
    });
  });

  it('refuses a run with no output at all', async () => {
    const wf = studioWorkflow({ steps: [{ $type: 'training', input: { ecosystem: 'sdxl' } }] });
    await expect(
      createDraftModelFromWorkflow({ user: USER, workflow: wf, selectedEpochNumber: 1 })
    ).rejects.toThrow(NOT_APPROVED);
  });

  it.each(REFUSED_STATUSES)(
    're-entry on an already-materialized draft is refused too when the status is %s',
    async (status) => {
      mockFindDrafts.mockResolvedValue([{ id: 77, modelVersions: [{ id: 88 }] }] as never);
      await expect(
        createDraftModelFromWorkflow({
          user: USER,
          workflow: runWithModeration(status),
          selectedEpochNumber: 1,
        })
      ).rejects.toThrow(NOT_APPROVED);
    }
  );
});

describe('training moderation gate — assertTrainingSourcePublishable', () => {
  const STAMPED = {
    trainingStudioWorkflowId: 'wf-studio-1',
    trainingStudioModerationApproved: true,
  };
  const UNSTAMPED = { trainingStudioWorkflowId: 'wf-studio-1' };
  const args = { modelId: 42, meta: UNSTAMPED, ownerId: 5, callerId: 5 };
  /** The approval-stamp writes made, as [modelId]. */
  const stampWrites = () =>
    dbMock.dbWrite.$executeRaw.mock.calls.map((call) => (call as unknown[]).slice(1));

  beforeEach(() => {
    mockGetToken.mockResolvedValue('owner-token');
  });

  it.each([null, undefined, {}])(
    'does not read anything for a model whose meta (%s) names no workflow',
    async (meta) => {
      await expect(assertTrainingSourcePublishable({ ...args, meta })).resolves.toEqual([]);
      expect(mockGetWorkflow).not.toHaveBeenCalled();
      expect(mockGetToken).not.toHaveBeenCalled();
    }
  );

  // Case 1
  it('passes a stamped model without reading its workflow', async () => {
    mockGetWorkflow.mockResolvedValue(runWithModeration('rejected'));
    await expect(assertTrainingSourcePublishable({ ...args, meta: STAMPED })).resolves.toEqual([]);
    expect(mockGetWorkflow).not.toHaveBeenCalled();
    expect(stampWrites()).toEqual([]);
  });

  // Case 2
  it('allows an approved run, reading it with the owner token, and backfills the stamp', async () => {
    mockGetWorkflow.mockResolvedValue(runWithModeration('approved'));
    await expect(assertTrainingSourcePublishable(args)).resolves.toEqual([]);
    expect(mockGetToken).toHaveBeenCalledWith(5, undefined, {
      bypassCache: false,
      allowRestricted: false,
    });
    expect(mockGetWorkflow).toHaveBeenCalledWith({
      token: 'owner-token',
      path: { workflowId: 'wf-studio-1' },
    });
    expect(stampWrites()).toEqual([[42]]);
  });

  it('mints the owner token with the cache bypass when a moderator publishes', async () => {
    mockGetWorkflow.mockResolvedValue(runWithModeration('approved'));
    await assertTrainingSourcePublishable({ ...args, callerId: 999 });
    expect(mockGetToken).toHaveBeenCalledWith(5, undefined, {
      bypassCache: true,
      allowRestricted: true,
    });
  });

  it.each([...REFUSED_STATUSES, undefined])(
    'refuses a readable run whose status is %s, and does not stamp',
    async (status) => {
      mockGetWorkflow.mockResolvedValue(runWithModeration(status));
      await expect(assertTrainingSourcePublishable(args)).rejects.toThrow(NOT_APPROVED);
      expect(stampWrites()).toEqual([]);
    }
  );

  it('refuses a readable unapproved run when the stamp is explicitly false', async () => {
    mockGetWorkflow.mockResolvedValue(runWithModeration('rejected'));
    await expect(
      assertTrainingSourcePublishable({
        ...args,
        meta: { ...UNSTAMPED, trainingStudioModerationApproved: false },
      })
    ).rejects.toThrow(NOT_APPROVED);
  });

  it('marks a refusal so callers can tell it from other errors', async () => {
    mockGetWorkflow.mockResolvedValue(runWithModeration('rejected'));
    const error = await assertTrainingSourcePublishable(args).catch((e: unknown) => e);
    expect(isTrainingNotApprovedRefusal(error)).toBe(true);
    expect(isTrainingNotApprovedRefusal(new Error('dataset has not been approved'))).toBe(false);
  });

  it('still passes when the stamp write fails', async () => {
    mockGetWorkflow.mockResolvedValue(runWithModeration('approved'));
    dbMock.dbWrite.$executeRaw.mockRejectedValueOnce(new Error('db down'));
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(assertTrainingSourcePublishable(args)).resolves.toEqual([]);
    } finally {
      consoleSpy.mockRestore();
    }
  });

  // Case 3
  it('passes an unstamped model whose workflow the orchestrator no longer returns (NOT_FOUND)', async () => {
    mockGetWorkflow.mockRejectedValue(new TRPCError({ code: 'NOT_FOUND', message: 'gone' }));
    await expect(assertTrainingSourcePublishable(args)).resolves.toEqual([]);
    expect(stampWrites()).toEqual([]);
  });

  it('rethrows any other read failure instead of publishing unchecked', async () => {
    mockGetWorkflow.mockRejectedValue(
      new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'orchestrator down' })
    );
    await expect(assertTrainingSourcePublishable(args)).rejects.toThrow('orchestrator down');
  });
});

/**
 * A finished run whose checkpoint blobs have expired, in the shape the orchestrator returns it: the
 * epochs are still listed with `available: false`, and the moderation status is still reported
 * (it is derived from the step's jobs, not from the blobs).
 */
function expiredRun(moderationStatus: string | undefined): Workflow {
  return studioWorkflow({
    steps: [
      {
        $type: 'training',
        input: { ecosystem: 'sdxl' },
        output: {
          ...(moderationStatus !== undefined && { moderationStatus }),
          epochs: [
            { epochNumber: 1, model: { id: 'b1', available: false } },
            { epochNumber: 2, model: { id: 'b2', available: false } },
          ],
        },
      },
    ],
  });
}

describe('approval stamp on re-entry', () => {
  it('stamps an approved re-entry on a draft that has no stamp yet', async () => {
    mockFindDrafts.mockResolvedValue([
      { id: 77, meta: { trainingStudioWorkflowId: 'wf-studio-1' }, modelVersions: [{ id: 88 }] },
    ] as never);
    await createDraftModelFromWorkflow({
      user: USER,
      workflow: studioWorkflow(),
      selectedEpochNumber: 3,
    });
    expect(dbMock.dbWrite.$executeRaw).toHaveBeenCalledTimes(1);
    const [sql, ...values] = dbMock.dbWrite.$executeRaw.mock.calls[0] as [
      TemplateStringsArray,
      ...unknown[]
    ];
    expect(sql.join('$1').replace(/\s+/g, ' ').trim()).toBe(
      `UPDATE "Model" SET meta = jsonb_set(COALESCE(meta, '{}'::jsonb), '{trainingStudioModerationApproved}', 'true'::jsonb) WHERE id = $1`
    );
    expect(values).toEqual([77]);
  });

  it('still returns the draft when the stamp write fails', async () => {
    mockFindDrafts.mockResolvedValue([
      { id: 77, meta: null, modelVersions: [{ id: 88 }] },
    ] as never);
    dbMock.dbWrite.$executeRaw.mockRejectedValueOnce(new Error('db down'));
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(
      createDraftModelFromWorkflow({
        user: USER,
        workflow: studioWorkflow(),
        selectedEpochNumber: 3,
      })
    ).resolves.toMatchObject({ modelId: 77, modelVersionId: 88 });
    consoleSpy.mockRestore();
  });

  it('does not write when the draft already carries the stamp', async () => {
    mockFindDrafts.mockResolvedValue([
      {
        id: 77,
        meta: { trainingStudioWorkflowId: 'wf-studio-1', trainingStudioModerationApproved: true },
        modelVersions: [{ id: 88 }],
      },
    ] as never);
    await createDraftModelFromWorkflow({
      user: USER,
      workflow: studioWorkflow(),
      selectedEpochNumber: 3,
    });
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
  });

  it('does not stamp a re-entry the gate refuses', async () => {
    mockFindDrafts.mockResolvedValue([
      { id: 77, meta: null, modelVersions: [{ id: 88 }] },
    ] as never);
    await expect(
      createDraftModelFromWorkflow({
        user: USER,
        workflow: runWithModeration('rejected'),
        selectedEpochNumber: 1,
      })
    ).rejects.toThrow(NOT_APPROVED);
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
  });
});

describe('training moderation gate — runs whose blobs have expired', () => {
  it('re-entry on an existing draft of an approved expired run resolves with a null epoch', async () => {
    mockFindDrafts.mockResolvedValue([{ id: 77, modelVersions: [{ id: 88 }] }] as never);
    await expect(
      createDraftModelFromWorkflow({
        user: USER,
        workflow: expiredRun('approved'),
        selectedEpochNumber: 2,
      })
    ).resolves.toEqual({
      modelId: 77,
      modelVersionId: 88,
      target: 'new-model',
      selectedEpoch: null,
    });
  });

  it('a first entry on an approved expired run is refused for having no checkpoint, not by the gate', async () => {
    await expect(
      createDraftModelFromWorkflow({
        user: USER,
        workflow: expiredRun('approved'),
        selectedEpochNumber: 1,
      })
    ).rejects.toThrow(/no downloadable checkpoint/);
    expect(mockUpsertModel).not.toHaveBeenCalled();
  });

  it.each(['rejected', undefined])(
    'an expired run reporting %s is refused by the gate, on re-entry too',
    async (status) => {
      mockFindDrafts.mockResolvedValue([{ id: 77, modelVersions: [{ id: 88 }] }] as never);
      await expect(
        createDraftModelFromWorkflow({
          user: USER,
          workflow: expiredRun(status),
          selectedEpochNumber: 1,
        })
      ).rejects.toThrow(NOT_APPROVED);
    }
  );
});

describe('stampWorkflowDraftModel', () => {
  beforeEach(() => {
    mockUpdateWorkflow.mockResolvedValue({});
  });

  it('merges the draft ids into the existing metadata without a `published` flag', async () => {
    await stampWorkflowDraftModel({
      token: 'tok',
      workflow: studioWorkflow(),
      modelId: 42,
      modelVersionId: 43,
    });
    expect(mockUpdateWorkflow).toHaveBeenCalledWith({
      token: 'tok',
      workflowId: 'wf-studio-1',
      metadata: {
        name: 'My Character',
        trigger: 'mychar',
        modelId: 42,
        modelVersionId: 43,
      },
    });
  });

  it('no-ops when the same ids are already stamped — the idempotent re-entry costs nothing', async () => {
    const wf = studioWorkflow({
      metadata: { name: 'My Character', modelId: 42, modelVersionId: 43 },
    });
    await stampWorkflowDraftModel({ token: 'tok', workflow: wf, modelId: 42, modelVersionId: 43 });
    expect(mockUpdateWorkflow).not.toHaveBeenCalled();
  });

  it('never throws — the publish entry must not fail on a stamp error', async () => {
    mockUpdateWorkflow.mockRejectedValue(new Error('orchestrator down'));
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(
      stampWorkflowDraftModel({
        token: 'tok',
        workflow: studioWorkflow(),
        modelId: 42,
        modelVersionId: 43,
      })
    ).resolves.toBeUndefined();
    consoleSpy.mockRestore();
  });
});

describe('stampWorkflowPublished', () => {
  beforeEach(() => {
    mockGetToken.mockResolvedValue('owner-token');
    mockGetWorkflow.mockResolvedValue({
      id: 'wf-studio-1',
      metadata: { name: 'My Character', trigger: 'mychar', v: 1 },
    });
    mockUpdateWorkflow.mockResolvedValue({});
  });

  it('merges the publish stamp into the existing metadata instead of replacing it', async () => {
    await stampWorkflowPublished({
      ownerId: 5,
      callerId: 5,
      workflowId: 'wf-studio-1',
      modelId: 42,
      modelVersionId: 43,
    });
    expect(mockUpdateWorkflow).toHaveBeenCalledWith({
      token: 'owner-token',
      workflowId: 'wf-studio-1',
      metadata: {
        name: 'My Character',
        trigger: 'mychar',
        v: 1,
        published: true,
        modelId: 42,
        modelVersionId: 43,
      },
    });
  });

  it('mints the token for the model OWNER, bypassing the per-pod cache when a moderator publishes', async () => {
    await stampWorkflowPublished({
      ownerId: 5,
      callerId: 999,
      workflowId: 'wf-studio-1',
      modelId: 42,
    });
    expect(mockGetToken).toHaveBeenCalledWith(5, undefined, {
      bypassCache: true,
      allowRestricted: true,
    });

    mockGetToken.mockClear();
    await stampWorkflowPublished({
      ownerId: 5,
      callerId: 5,
      workflowId: 'wf-studio-1',
      modelId: 42,
    });
    expect(mockGetToken).toHaveBeenCalledWith(5, undefined, {
      bypassCache: false,
      allowRestricted: false,
    });
  });

  it('never throws — an unreachable orchestrator must not fail the publish', async () => {
    mockUpdateWorkflow.mockRejectedValue(new Error('orchestrator down'));
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(
      stampWorkflowPublished({ ownerId: 5, callerId: 5, workflowId: 'wf-studio-1', modelId: 42 })
    ).resolves.toBeUndefined();
    consoleSpy.mockRestore();
  });
});

describe('publishing Kohya Studio runs', () => {
  const input = {
    engine: 'kohya',
    model: trainingModelInfo.illustrious.air,
    steps: 2000,
    maxTrainEpochs: 10,
    numRepeats: 20,
    trainBatchSize: 2,
    resolution: 1024,
    unetLR: 0.0005,
    textEncoderLR: 0,
    trainTextEncoder: false,
    networkDim: 32,
    networkAlpha: 16,
    optimizerType: 'Lion8bit',
    lrScheduler: 'polynomial',
    lrSchedulerNumCycles: 3,
    enableBucket: true,
    keepTokens: 1,
    clipSkip: 1,
    flipAugmentation: false,
    noiseOffset: 0,
    minSnrGamma: 5,
    shuffleCaption: true,
    seed: 42,
    vParameterization: true,
    zeroTerminalSnr: true,
    samples: { prompts: ['mychar, portrait'], negativePrompt: 'blurry' },
  };
  const kohyaWorkflow = (model = input.model) => {
    const wf = studioWorkflow();
    (wf.steps![0] as unknown as { input: object }).input = { ...input, model };
    return wf;
  };

  it('stores the actual engine and all supported Kohya controls', async () => {
    await createDraftModelFromWorkflow({
      user: USER,
      workflow: kohyaWorkflow(),
      selectedEpochNumber: 1,
    });
    const version = mockUpsertModelVersion.mock.calls[0]![0];
    expect(version.baseModel).toBe('Illustrious');
    expect(version.trainingDetails.negativePrompt).toBe('blurry');
    expect(version.trainingDetails.params).toMatchObject({
      engine: 'kohya',
      optimizerType: 'Lion8bit',
      lrScheduler: 'polynomial',
      targetSteps: 2000,
      maxTrainEpochs: 10,
      numRepeats: 20,
      trainBatchSize: 2,
      vParameterization: true,
      zeroTerminalSnr: true,
    });
    expect(trainingDetailsObj.safeParse(version.trainingDetails).success).toBe(true);
  });

  it.each(['Pony', 'Illustrious', 'NoobAI', 'SDXL 1.0', 'SDXL Lightning'])(
    'preserves custom checkpoint classification %s when its AIR uses sdxl',
    async (baseModel) => {
      // The custom checkpoint's lookup; the run-destination lookup finds no draft.
      dbMock.dbWrite.modelVersion.findFirst.mockImplementation((async (args: {
        where: { id?: number };
      }) => (args.where.id === 456 ? { baseModel } : null)) as never);
      const model = 'urn:air:sdxl:checkpoint:civitai:123@456';
      await createDraftModelFromWorkflow({
        user: USER,
        workflow: kohyaWorkflow(model),
        selectedEpochNumber: 1,
      });
      const version = mockUpsertModelVersion.mock.calls[0]![0];
      expect(version.baseModel).toBe(baseModel);
      expect(version.trainingDetails.baseModel).toBe(model);
      expect(dbMock.dbWrite.modelVersion.findFirst).toHaveBeenCalledWith({
        where: { id: 456, modelId: 123 },
        select: { baseModel: true },
      });
    }
  );
});

describe('the run named on each version', () => {
  it("links a Studio-born v1 to the run in the version's own meta, as well as the model's", async () => {
    await createDraftModelFromWorkflow({
      user: USER,
      workflow: studioWorkflow(),
      selectedEpochNumber: 1,
    });
    expect(mockUpsertModelVersion.mock.calls[0]![0].meta).toEqual({
      trainingStudioWorkflowId: 'wf-studio-1',
      trainingStudioModerationApproved: true,
    });
  });

  it("never resolves a run to another run's version on its model", async () => {
    // The run's own v1 was deleted; the model it named still holds a version added from another run.
    mockFindDrafts.mockResolvedValue([
      {
        id: 77,
        meta: { trainingStudioWorkflowId: 'wf-studio-1', trainingStudioModerationApproved: true },
        modelVersions: [{ id: 89, meta: { trainingStudioWorkflowId: 'wf-other' } }],
      },
    ] as never);
    const result = await createDraftModelFromWorkflow({
      user: USER,
      workflow: studioWorkflow(),
      selectedEpochNumber: 1,
    });
    // A fresh draft instead of handing back version 89 for this run's checkpoint.
    expect(result).toMatchObject({ modelId: 100, modelVersionId: 200, target: 'new-model' });
  });

  it('resumes a run that was added to an existing model as that version, not a new model', async () => {
    versionsNamingRun([
      {
        id: 61,
        meta: { trainingStudioWorkflowId: 'wf-studio-1', trainingStudioModerationApproved: true },
        model: { id: 60, meta: null },
      },
    ]);
    const result = await createDraftModelFromWorkflow({
      user: USER,
      workflow: studioWorkflow(),
      selectedEpochNumber: 1,
    });
    expect(result).toMatchObject({ modelId: 60, modelVersionId: 61, target: 'existing-model' });
    expect(mockUpsertModel).not.toHaveBeenCalled();
    expect(mockUpsertModelVersion).not.toHaveBeenCalled();
  });
});

describe('createDraftVersionFromWorkflow', () => {
  const TARGET_ID = 60;
  const addVersion = (modelId = TARGET_ID) =>
    createDraftVersionFromWorkflow({
      user: USER,
      workflow: studioWorkflow(),
      selectedEpochNumber: 1,
      modelId,
    });
  const withTarget = (target: { id: number; meta: unknown } | null) =>
    mockFindFirst.mockResolvedValue(target as never);
  // The target's version names; no version names the run yet.
  const NAMES = [{ name: 'v1' }, { name: 'v3' }, { name: 'Final' }];

  beforeEach(() => {
    versionsNamingRun([], NAMES);
    withTarget({ id: TARGET_ID, meta: null });
  });

  it('adds a Draft Trained version linked to the run, named past the highest vN', async () => {
    const result = await addVersion();
    expect(result).toMatchObject({
      modelId: TARGET_ID,
      modelVersionId: 200,
      target: 'existing-model',
    });
    expect(mockUpsertModel).not.toHaveBeenCalled();
    const version = mockUpsertModelVersion.mock.calls[0]![0];
    expect(version).toMatchObject({
      modelId: TARGET_ID,
      name: 'v4',
      uploadType: 'Trained',
      status: 'Draft',
      trainedWords: ['mychar'],
      meta: { trainingStudioWorkflowId: 'wf-studio-1', trainingStudioModerationApproved: true },
    });
    expect(trainingDetailsObj.safeParse(version.trainingDetails).success).toBe(true);
    // The same Training Data placeholder a v1 gets, carrying the run for the epoch picker.
    expect(mockCreateFile.mock.calls[0]![0]).toMatchObject({
      type: 'Training Data',
      modelVersionId: 200,
      metadata: { trainingResults: { workflowId: 'wf-studio-1' } },
    });
  });

  it("looks the target up on the caller's own LoRA models, with no moderator bypass", async () => {
    await createDraftVersionFromWorkflow({
      user: { id: USER.id, isModerator: true } as SessionUser,
      workflow: studioWorkflow(),
      selectedEpochNumber: 1,
      modelId: TARGET_ID,
    });
    expect(mockFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: TARGET_ID, userId: USER.id, type: 'LORA' }),
      })
    );
  });

  it.each([
    ['not one of the caller’s eligible models', null],
    ['marked cannot-publish', { id: TARGET_ID, meta: { cannotPublish: true } }],
  ])('refuses a target that is %s, before any write', async (_, target) => {
    withTarget(target);
    const error = await addVersion().catch((e) => e);
    expect(getPublishRefusalReason(error)).toBe('model-not-eligible');
    expect(mockUpsertModelVersion).not.toHaveBeenCalled();
    expect(mockCreateFile).not.toHaveBeenCalled();
  });

  it('resumes the version the run was already added as on the same model', async () => {
    versionsNamingRun(
      [
        {
          id: 61,
          meta: { trainingStudioWorkflowId: 'wf-studio-1', trainingStudioModerationApproved: true },
          model: { id: TARGET_ID, meta: null },
        },
      ],
      NAMES
    );
    await expect(addVersion()).resolves.toMatchObject({
      modelId: TARGET_ID,
      modelVersionId: 61,
      target: 'existing-model',
    });
    expect(mockUpsertModelVersion).not.toHaveBeenCalled();
  });

  it('refuses a run whose draft is on another model', async () => {
    mockFindDrafts.mockResolvedValue([
      { id: 77, meta: null, modelVersions: [{ id: 88 }] },
    ] as never);
    const error = await addVersion().catch((e) => e);
    expect(getPublishRefusalReason(error)).toBe('already-published-elsewhere');
    expect(mockUpsertModelVersion).not.toHaveBeenCalled();
  });

  it('refuses an unapproved run before looking anything up', async () => {
    const wf = studioWorkflow();
    (wf.steps![0] as unknown as { output: { moderationStatus: string } }).output.moderationStatus =
      'underReview';
    await expect(
      createDraftVersionFromWorkflow({
        user: USER,
        workflow: wf,
        selectedEpochNumber: 1,
        modelId: TARGET_ID,
      })
    ).rejects.toSatisfy(isTrainingNotApprovedRefusal);
    expect(mockFindDrafts).not.toHaveBeenCalled();
    expect(mockFindFirst).not.toHaveBeenCalled();
  });
});

describe('assertBaseModelPublishableBy', () => {
  const HIDDEN = 'Fibo 2.0 Turbo';

  it('refuses a creator a hidden base model', () => {
    let error: unknown;
    try {
      assertBaseModelPublishableBy(USER, HIDDEN);
    } catch (e) {
      error = e;
    }
    expect(getPublishRefusalReason(error)).toBe('unsupported-base');
  });

  it('lets a moderator publish on a hidden base model', () => {
    expect(() =>
      assertBaseModelPublishableBy({ ...USER, isModerator: true } as SessionUser, HIDDEN)
    ).not.toThrow();
  });

  it('lets a creator publish on a shown base model', () => {
    expect(() => assertBaseModelPublishableBy(USER, 'Fibo 2.0')).not.toThrow();
  });
});
