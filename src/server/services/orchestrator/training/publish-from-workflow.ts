import { Air } from '@civitai/orchestration-client';
import type {
  ImageResourceTrainingOutput,
  ImageResouceTrainingModerationStatus,
  ImageResourceTrainingStep,
  TrainingModerationStatus,
  TrainingOutput,
  TrainingStep,
  Workflow,
} from '@civitai/orchestration-client';
import type { Prisma } from '@prisma/client';
import { TRPCError } from '@trpc/server';
import type { SessionUser } from '~/types/session';
import { getOrchestratorToken } from '~/server/orchestrator/get-orchestrator-token';
import { upsertModel } from '~/server/services/model.service';
import { upsertModelVersion } from '~/server/services/model-version.service';
import { createFile } from '~/server/services/model-file.service';
import { getWorkflow, updateWorkflow } from '~/server/services/orchestrator/workflows';
import { throwBadRequestError, throwNotFoundError } from '~/server/utils/errorHandling';
import { withDistributedLock } from '~/server/utils/distributed-lock';
import { constants } from '~/server/common/constants';
import { dbRead, dbWrite } from '~/server/db/client';
import { logToAxiom } from '~/server/logging/client';
import type { TrainingResultsV2 } from '~/server/schema/model-file.schema';
import type { ModelMeta } from '~/server/schema/model.schema';
import { sampleSlotUrl } from '~/server/services/orchestrator/training/workflow-state';
import { studioModelNotOwnerDeleted } from '~/server/services/orchestrator/training/studio-draft-filter';
import { studioWithheldWorkflowIds } from '~/server/services/orchestrator/training/studio-withheld';
import type * as z from 'zod';
import {
  aiToolkitTrainingDetailsParams,
  studioKohyaTrainingDetailsParams,
  type TrainingDetailsBaseModelList,
  type TrainingDetailsObj,
} from '~/server/schema/model-version.schema';
import {
  trainingBaseModelTypesAudio,
  trainingBaseModelTypesVideo,
  trainingModelInfo,
  type TrainingBaseModelType,
} from '~/utils/training';
import { type BaseModel, isHiddenBaseModel } from '~/shared/constants/basemodel.constants';
import { truncateModelName } from '~/shared/constants/model-name.constants';
import {
  Availability,
  ModelFileVisibility,
  ModelStatus,
  ModelType,
  ModelUploadType,
  TrainingStatus,
} from '~/shared/utils/prisma/enums';

type TrainingStudioMeta = {
  name?: string;
  trigger?: string;
  /** The Studio's LoRA type id (`character`/`style`/`concept`/`effect`). */
  loraType?: string;
};

type TrainingModelType = (typeof constants.trainingModelTypes)[number];

/** The Studio's lowercase LoRA type id as the trainer's `trainingModelTypes` value, or undefined for a
 *  run that didn't record one (a foreign or pre-type run). */
function mapLoraTypeToTrainingModelType(
  loraType: string | undefined
): TrainingModelType | undefined {
  if (!loraType) return undefined;
  return constants.trainingModelTypes.find((type) => type.toLowerCase() === loraType.toLowerCase());
}

/** The training step's input, read defensively — the client types `input` loosely and a foreign run may
 * carry only some of these. `model` is the AIR (imageResourceTraining path); `ecosystem`/`modelVariant`
 * identify an AI Toolkit base. The AI-Toolkit hyperparameters sit alongside under their trainingDetails names. */
type TrainingStepInputLike = {
  model?: string;
  ecosystem?: string;
  modelVariant?: string;
  epochs?: number;
  steps?: number;
  triggerWord?: string;
  samples?: { prompts?: string[]; negativePrompt?: string | null };
} & Record<string, unknown>;

type AiToolkitParams = z.infer<typeof aiToolkitTrainingDetailsParams>;

/** For the required hyperparameters only: used when the step lacks one or carries a value
 * `trainingDetails` rejects, so the stored params always parse. */
const REQUIRED_HYPERPARAMETER_DEFAULTS = {
  resolution: null,
  lr: 0,
  textEncoderLr: null,
  trainTextEncoder: false,
  lrScheduler: 'constant',
  optimizerType: 'adamw',
  networkDim: null,
  networkAlpha: null,
  noiseOffset: null,
  minSnrGamma: null,
  flipAugmentation: false,
  shuffleTokens: false,
  keepTokens: 0,
} satisfies Partial<AiToolkitParams>;

// Written from the run's identity instead; `continueFrom` would make a wizard retrain of the published
// version continue from the source LoRA.
const NON_HYPERPARAMETER_KEYS = new Set<string>([
  'engine',
  'ecosystem',
  'modelVariant',
  'continueFrom',
]);

/** The run's hyperparameters, read from the step input for every key the AI-Toolkit trainingDetails
 * schema declares, so a knob added to the schema is carried without touching this list. */
function readStepHyperparameters(input: TrainingStepInputLike) {
  const params: Record<string, unknown> = { ...REQUIRED_HYPERPARAMETER_DEFAULTS };
  const rejected: string[] = [];
  for (const [key, field] of Object.entries(aiToolkitTrainingDetailsParams.shape)) {
    if (NON_HYPERPARAMETER_KEYS.has(key) || input[key] === undefined) continue;
    const parsed = field.safeParse(input[key]);
    if (parsed.success) params[key] = parsed.data;
    else rejected.push(key);
  }
  return {
    params: params as typeof REQUIRED_HYPERPARAMETER_DEFAULTS & Partial<AiToolkitParams>,
    rejected,
  };
}

export function getTrainingStep(workflow: Workflow) {
  const step = workflow.steps?.find((s) => (s as { $type?: string }).$type === 'training') as
    | TrainingStep
    | undefined;
  if (step) return { step, stepType: 'training' as const };
  const legacy = workflow.steps?.find(
    (s) => (s as { $type?: string }).$type === 'imageResourceTraining'
  ) as ImageResourceTrainingStep | undefined;
  if (legacy) return { step: legacy, stepType: 'imageResourceTraining' as const };
  const first = workflow.steps?.[0] as TrainingStep | ImageResourceTrainingStep | undefined;
  if (!first) throw throwBadRequestError('Workflow has no training step');
  const stepType = (first as { $type?: string }).$type;
  if (stepType !== 'training' && stepType !== 'imageResourceTraining')
    throw throwBadRequestError(`Unsupported training step type: ${stepType ?? 'unknown'}`);
  return { step: first, stepType };
}

// A typed literal rather than the client's runtime enum object: `@civitai/orchestration-client` is mocked in the
// unit test setup, so a value import from it is undefined there.
const APPROVED_TRAINING_MODERATION_STATUS = 'approved' satisfies TrainingModerationStatus &
  ImageResouceTrainingModerationStatus;

const TRAINING_NOT_APPROVED_MESSAGE =
  "This training run's dataset has not been approved, so a model can't be created or published from it.";

export type PublishRefusalReason =
  | 'not-approved'
  | 'unsupported-base'
  | 'no-checkpoint'
  | 'model-not-eligible'
  | 'already-published-elsewhere';

/** Where a run is published: a new draft model, or a new draft version on one of the owner's models. */
export type PublishTarget = 'new-model' | 'existing-model';

/**
 * The `cause` on a refusal the user can act on, so the from-orchestrator page can explain it by
 * `reason` without matching on message text (or showing the message, which may name internals).
 */
export class PublishRefusalError extends Error {
  constructor(readonly reason: PublishRefusalReason, message: string) {
    super(message);
    this.name = 'PublishRefusalError';
  }
}

/** The `cause` on every refusal from the training moderation gate. */
export class TrainingNotApprovedError extends PublishRefusalError {
  constructor(message: string) {
    super('not-approved', message);
    this.name = 'TrainingNotApprovedError';
  }
}

export function isTrainingNotApprovedRefusal(error: unknown): boolean {
  return error instanceof TRPCError && error.cause instanceof TrainingNotApprovedError;
}

export function getPublishRefusalReason(error: unknown): PublishRefusalReason | null {
  return error instanceof TRPCError && error.cause instanceof PublishRefusalError
    ? error.cause.reason
    : null;
}

function refuse(message: string): never {
  throw throwBadRequestError(message, new TrainingNotApprovedError(message));
}

/**
 * Throws unless the run's training step reports an `approved` training-data moderation status. Both
 * step types carry the same four values (`evaluating`, `underReview`, `approved`, `rejected`), so the
 * comparison is against the one approved value: every other status, a step with no status, and a step
 * with no output at all are refused. Shared by `createDraftModelFromWorkflow` and
 * `assertTrainingSourcePublishable`, so the two cannot disagree about what counts as approved.
 */
export function assertTrainingModerationApproved(workflow: Workflow): void {
  if (!isTrainingModerationApproved(workflow)) refuse(TRAINING_NOT_APPROVED_MESSAGE);
}

/** Only moderators may publish a run whose base model is still hidden. */
export function assertBaseModelPublishableBy(user: SessionUser, baseModel: BaseModel): void {
  if (user.isModerator || !isHiddenBaseModel(baseModel)) return;
  const message = `${baseModel} models can't be created from Training Studio yet.`;
  throw throwBadRequestError(message, new PublishRefusalError('unsupported-base', message));
}

/** The test `assertTrainingModerationApproved` applies, as a boolean: false for a run with no
 *  readable training step. */
export function isTrainingModerationApproved(workflow: Workflow): boolean {
  let output: TrainingOutput | ImageResourceTrainingOutput | null | undefined;
  try {
    output = getTrainingStep(workflow).step.output as typeof output;
  } catch {
    return false;
  }
  return output?.moderationStatus === APPROVED_TRAINING_MODERATION_STATUS;
}

/**
 * Resolve the workflow's training base model to a real `ModelVersion.baseModel`, its type, and the
 * `trainingDetails.baseModel` key the wizard/orchestrator expect. Prefers the run's exact AIR, then its
 * AI Toolkit ecosystem (+ variant). A base outside `trainingModelInfo` (a custom AIR, a foreign or older
 * run) is unresolvable — throws, so the caller can refuse rather than write a malformed version.
 */
type TrainingModelInfoEntry = (typeof trainingModelInfo)[TrainingDetailsBaseModelList];

export function mapTrainingBaseModelToBaseModel(workflow: Workflow): {
  baseModel: BaseModel;
  trainingBaseModelType: TrainingBaseModelType;
  trainingKey: TrainingDetailsBaseModelList;
  info: TrainingModelInfoEntry;
} {
  const { step } = getTrainingStep(workflow);
  const input = ((step as { input?: TrainingStepInputLike }).input ?? {}) as TrainingStepInputLike;

  const entries = Object.entries(trainingModelInfo) as [
    TrainingDetailsBaseModelList,
    TrainingModelInfoEntry
  ][];

  let match = input.model ? entries.find(([, info]) => info.air === input.model) : undefined;
  if (!match && input.engine === 'kohya' && input.model) {
    const family = Air.parseSafe(input.model)?.ecosystem;
    const key =
      family === 'pony'
        ? 'pony'
        : family === 'illustrious' || family === 'noobai'
        ? 'illustrious'
        : undefined;
    match = entries.find(([name]) => name === key);
    if (!match) match = entries.find(([, info]) => info.aiToolkit?.ecosystem === family);
  }
  if (!match && input.ecosystem) {
    match = entries.find(
      ([, info]) =>
        info.aiToolkit?.ecosystem === input.ecosystem &&
        (input.modelVariant == null || info.aiToolkit?.modelVariant === input.modelVariant)
    );
  }
  if (!match && input.ecosystem)
    match = entries.find(([, info]) => info.aiToolkit?.ecosystem === input.ecosystem);

  if (!match) {
    const message =
      'This training run uses a base model that can no longer be published from Training Studio.';
    throw throwBadRequestError(message, new PublishRefusalError('unsupported-base', message));
  }

  const [trainingKey, info] = match;
  return {
    baseModel: info.baseModel,
    trainingBaseModelType: info.type,
    trainingKey,
    info,
  };
}

async function customKohyaBaseModel(input: TrainingStepInputLike): Promise<BaseModel | undefined> {
  if (input.engine !== 'kohya' || !input.model) return;
  if (Object.values(trainingModelInfo).some((info) => info.air === input.model)) return;
  const air = Air.parseSafe(input.model);
  if (air?.source !== 'civitai') return;
  const versionId = Number(air.version);
  const modelId = Number(air.id);
  if (
    !Number.isSafeInteger(versionId) ||
    versionId <= 0 ||
    !Number.isSafeInteger(modelId) ||
    modelId <= 0
  )
    throw throwBadRequestError('The custom training checkpoint has an invalid model version.');
  const checkpoint = await dbWrite.modelVersion.findFirst({
    where: { id: versionId, modelId },
    select: { baseModel: true },
  });
  if (!checkpoint) throw throwBadRequestError('The custom training checkpoint could not be found.');
  return checkpoint.baseModel as BaseModel;
}

function toIso(value?: string | null): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/**
 * Map a training workflow's epochs into `TrainingResultsV2` — the shape the wizard's epoch picker
 * and the generator's epoch resolver both read off `metadata.trainingResults`. Mirrors
 * `deriveTrainingWorkflowState`'s field reads for the two step types, but does NOT require
 * `step.metadata.modelFileId` (training-studio runs are created without one).
 */
export function mapWorkflowToTrainingResultsV2(workflow: Workflow): TrainingResultsV2 {
  const { step, stepType } = getTrainingStep(workflow);
  const submittedAt = toIso(workflow.createdAt) ?? new Date().toISOString();
  const startedAt = toIso((step as { startedAt?: string | null }).startedAt);
  const completedAt = toIso((step as { completedAt?: string | null }).completedAt);

  let epochs: TrainingResultsV2['epochs'] = [];
  let sampleImagesPrompts: string[] = [];

  if (stepType === 'training') {
    const trainingStep = step as TrainingStep;
    const output = trainingStep.output as TrainingOutput | undefined;
    sampleImagesPrompts = trainingStep.input?.samples?.prompts ?? [];
    epochs = (output?.epochs ?? [])
      .filter((epoch) => epoch.model?.available !== false)
      .map((epoch) => ({
        epochNumber: epoch.epochNumber ?? -1,
        modelUrl: epoch.model?.url ?? '',
        modelSize: 0,
        sampleImages: (epoch.samples ?? []).map(sampleSlotUrl),
      }));
  } else {
    const output = (step as ImageResourceTrainingStep).output as
      | ImageResourceTrainingOutput
      | undefined;
    sampleImagesPrompts = output?.sampleImagesPrompts ?? [];
    epochs = (output?.epochs ?? []).map((epoch) => ({
      epochNumber: epoch.epochNumber ?? -1,
      modelUrl: epoch.blobUrl ?? '',
      modelSize: epoch.blobSize ?? 0,
      sampleImages: epoch.sampleImages ?? [],
    }));
  }

  return {
    version: 2,
    workflowId: workflow.id ?? 'unk',
    submittedAt,
    startedAt,
    completedAt,
    transactionData: [],
    history: [],
    epochs,
    sampleImagesPrompts,
  };
}

type TrainingStudioLink = Pick<
  ModelMeta,
  'trainingStudioWorkflowId' | 'trainingStudioModerationApproved'
>;

/**
 * Set `trainingStudioModerationApproved` on a model or version whose run was just checked and is
 * approved, as a single-key write so a concurrent meta write is not overwritten. Best-effort: a
 * failure is logged and the row stays unstamped.
 */
async function stampTrainingModerationApproved(
  row: { modelId: number } | { modelVersionId: number }
): Promise<void> {
  try {
    if ('modelId' in row)
      await dbWrite.$executeRaw`
        UPDATE "Model"
        SET meta = jsonb_set(COALESCE(meta, '{}'::jsonb), '{trainingStudioModerationApproved}', 'true'::jsonb)
        WHERE id = ${row.modelId}
      `;
    else
      await dbWrite.$executeRaw`
        UPDATE "ModelVersion"
        SET meta = jsonb_set(COALESCE(meta, '{}'::jsonb), '{trainingStudioModerationApproved}', 'true'::jsonb)
        WHERE id = ${row.modelVersionId}
      `;
  } catch (error) {
    console.error(`approval stamp backfill failed (${JSON.stringify(row)}):`, error);
  }
}

type RunDestination = { modelId: number; modelVersionId: number; target: PublishTarget };

const newest = <T extends { id: number }>(rows: T[]): T | undefined =>
  rows.reduce<T | undefined>((top, row) => (!top || row.id > top.id ? row : top), undefined);

/**
 * The model or version a run was already turned into, draft or published, if its owner still has it: a version that names the run in
 * its own meta, else (a draft made before versions carried the link) a model that names it. A run has
 * one live destination, so both publish entries resume it rather than make a second. A version found
 * on a model that names some other run (or none) is an added version. Backfills the approval stamp
 * on the row it found; the caller has just checked the run.
 */
async function findRunDestination(
  userId: number,
  workflowId: string
): Promise<RunDestination | null> {
  const linked = { path: ['trainingStudioWorkflowId'], equals: workflowId };
  // Both lookups match a handful of rows at most, so the newest is picked here: with `ORDER BY id
  // DESC LIMIT 1` Postgres walks the primary key backwards past every other row on a large account
  // instead of going through the user's models.
  // primary: decides whether this publish entry writes a second draft for the run.
  const versions = await dbWrite.modelVersion.findMany({
    where: {
      uploadType: ModelUploadType.Trained,
      meta: linked,
      model: { userId, ...studioModelNotOwnerDeleted(userId) },
    },
    select: { id: true, meta: true, model: { select: { id: true, meta: true } } },
  });
  const version = newest(versions);
  if (version) {
    if ((version.meta as TrainingStudioLink | null)?.trainingStudioModerationApproved !== true)
      await stampTrainingModerationApproved({ modelVersionId: version.id });
    const modelRun = (version.model.meta as TrainingStudioLink | null)?.trainingStudioWorkflowId;
    return {
      modelId: version.model.id,
      modelVersionId: version.id,
      target: modelRun === workflowId ? 'new-model' : 'existing-model',
    };
  }

  // primary: decides whether this publish entry writes a second draft for the run.
  const models = await dbWrite.model.findMany({
    where: {
      userId,
      uploadType: ModelUploadType.Trained,
      meta: linked,
      // A fresh draft made past the owner's delete is re-stamped onto the run by from-orchestrator.
      ...studioModelNotOwnerDeleted(userId),
    },
    select: {
      id: true,
      meta: true,
      // The run's own version is the model's oldest (highest index: versions added later go on
      // top), unless the owner reordered them.
      modelVersions: { select: { id: true, meta: true }, orderBy: { index: 'desc' } },
    },
  });
  // A restored draft and its replacement can both match; the run follows the newest.
  const model = newest(models);
  const ownVersion = model && runVersionOnItsModel(model.modelVersions, workflowId);
  if (!model || !ownVersion) return null;
  // A draft materialized before the approval stamp existed gets it here. Best-effort: a failed write
  // leaves the draft unstamped, which only matters once its workflow is gone.
  if ((model.meta as ModelMeta | null)?.trainingStudioModerationApproved !== true)
    await stampTrainingModerationApproved({ modelId: model.id });
  return { modelId: model.id, modelVersionId: ownVersion.id, target: 'new-model' };
}

/**
 * The version of a model linked to a run on the model only (a draft made before versions carried the
 * link): the oldest, given oldest-first, that names no other run. A version naming another run is that
 * run's: with this run's own version deleted, the model may hold only versions added from other runs.
 */
function runVersionOnItsModel<T extends { meta: unknown }>(
  oldestFirst: T[],
  workflowId: string
): T | undefined {
  return oldestFirst.find((version) => {
    const versionRun = (version.meta as TrainingStudioLink | null)?.trainingStudioWorkflowId;
    return !versionRun || versionRun === workflowId;
  });
}

type SelectedEpoch = TrainingResultsV2['epochs'][number];

/** The checks both publish entries make before anything is looked up or written, and the epoch the
 *  run is published from. */
async function prepareRunPublish({
  user,
  workflow,
  selectedEpochNumber,
}: {
  user: SessionUser;
  workflow: Workflow;
  selectedEpochNumber: number;
}): Promise<{
  workflowId: string;
  trainingResults: TrainingResultsV2;
  selectedEpoch?: SelectedEpoch;
}> {
  if (!workflow.id) throw throwBadRequestError('Workflow is missing an id');
  // Ahead of the idempotency lookup, so re-entry on an existing draft is refused too.
  assertTrainingModerationApproved(workflow);
  if (!user.isModerator && (await studioWithheldWorkflowIds(user.id, [workflow.id])).length > 0)
    throw throwNotFoundError('Training run not found');

  const trainingResults = mapWorkflowToTrainingResultsV2(workflow);
  const selectedEpoch =
    trainingResults.epochs.find((epoch) => epoch.epochNumber === selectedEpochNumber) ??
    trainingResults.epochs.at(-1);
  return { workflowId: workflow.id, trainingResults, selectedEpoch };
}

/**
 * The run's existing destination, after the same checks a publish entry makes: for the model picker,
 * which must send a run that already has a draft back to it rather than offer a second one.
 */
export async function getRunDestination({
  user,
  workflow,
}: {
  user: SessionUser;
  workflow: Workflow;
}): Promise<RunDestination | null> {
  const { workflowId } = await prepareRunPublish({ user, workflow, selectedEpochNumber: -1 });
  return findRunDestination(user.id, workflowId);
}

/**
 * The caller's models the run can be added to, for the picker: up to 100 matching `query`, those
 * whose newest version shares the run's training base model first (for a custom-checkpoint run, the
 * family it trains on, not the checkpoint's own base model). A different base model is allowed (a
 * model may mix them), so `sameBaseModel` only drives the order and the warning.
 */
export async function getStudioVersionTargets({
  userId,
  workflow,
  query,
}: {
  userId: number;
  workflow: Workflow;
  query?: string;
}) {
  const { baseModel } = mapTrainingBaseModelToBaseModel(workflow);
  const models = await dbRead.model.findMany({
    where: {
      ...studioVersionTargetWhere(userId),
      ...(query?.trim() && { name: { contains: query.trim(), mode: 'insensitive' } }),
    },
    orderBy: { updatedAt: 'desc' },
    take: 100,
    select: {
      id: true,
      name: true,
      meta: true,
      modelVersions: { select: { baseModel: true }, take: 1, orderBy: { index: 'asc' } },
    },
  });
  return models
    .filter(isVersionTargetEligible)
    .map((model) => {
      const latestBaseModel = model.modelVersions[0]?.baseModel ?? null;
      return {
        id: model.id,
        name: model.name,
        latestBaseModel,
        sameBaseModel: latestBaseModel === baseModel,
      };
    })
    .sort((a, b) => Number(b.sameBaseModel) - Number(a.sameBaseModel));
}

function assertHasCheckpoint(
  selectedEpoch: SelectedEpoch | undefined
): asserts selectedEpoch is SelectedEpoch {
  if (selectedEpoch?.modelUrl) return;
  const message = 'This training run has no downloadable checkpoint to publish.';
  throw throwBadRequestError(message, new PublishRefusalError('no-checkpoint', message));
}

/**
 * Everything a version trained by the run carries: its base model, trigger word, training details,
 * and the Studio's LoRA type. Shared by both publish entries, so a version added to an existing model
 * carries the same training links a Studio-born v1 does.
 */
async function readRunVersionData(user: SessionUser, workflow: Workflow) {
  const {
    baseModel,
    trainingBaseModelType,
    trainingKey,
    info: trainingInfo,
  } = mapTrainingBaseModelToBaseModel(workflow);
  assertBaseModelPublishableBy(user, baseModel);
  const { step } = getTrainingStep(workflow);
  const input = ((step as { input?: TrainingStepInputLike }).input ?? {}) as TrainingStepInputLike;
  const meta = (workflow.metadata ?? {}) as TrainingStudioMeta;

  const customBaseModel = await customKohyaBaseModel(input);
  const trigger = meta.trigger || input.triggerWord || undefined;

  const mediaType = (trainingBaseModelTypesVideo as readonly string[]).includes(
    trainingBaseModelType
  )
    ? 'video'
    : (trainingBaseModelTypesAudio as readonly string[]).includes(trainingBaseModelType)
    ? 'audio'
    : 'image';

  const trainingModelType = mapLoraTypeToTrainingModelType(meta.loraType);

  const hyperparameters = readStepHyperparameters(input);
  const kohyaParams =
    input.engine === 'kohya'
      ? studioKohyaTrainingDetailsParams.parse({
          ...input,
          engine: 'kohya',
          loraType: 'lora',
          targetSteps: input.steps,
        })
      : undefined;
  // A rejected value is stored as its default or dropped, which reads like a real value.
  if (!kohyaParams && hyperparameters.rejected.length)
    logToAxiom({
      name: 'training-studio-publish-param-rejected',
      type: 'warning',
      workflowId: workflow.id,
      keys: hyperparameters.rejected,
    }).catch(() => undefined);

  const trainingDetails: TrainingDetailsObj = {
    type: trainingModelType ?? 'Character',
    mediaType,
    baseModel: customBaseModel ? input.model : trainingKey,
    baseModelType: trainingBaseModelType,
    params: kohyaParams ?? {
      engine: 'ai-toolkit',
      ecosystem: input.ecosystem ?? trainingInfo.aiToolkit?.ecosystem ?? '',
      ...(input.modelVariant && { modelVariant: input.modelVariant }),
      ...hyperparameters.params,
    },
    samplePrompts: input.samples?.prompts ?? [],
    ...(input.engine === 'kohya' && input.samples?.negativePrompt
      ? { negativePrompt: input.samples.negativePrompt }
      : {}),
  };

  return {
    baseModel: customBaseModel ?? baseModel,
    trigger,
    trainingDetails,
    trainingModelType,
    defaultName:
      meta.name?.trim() ||
      workflow.tags?.find((tag) => tag.startsWith('name:'))?.slice('name:'.length),
  };
}

/**
 * Create the run's Draft Trained version on `modelId`, linked to the run in its own meta, with the
 * private Training Data placeholder the epoch picker and the dataset archive job read.
 */
async function createRunVersion({
  user,
  workflowId,
  modelId,
  name,
  version,
  trainingResults,
  selectedEpoch,
}: {
  user: SessionUser;
  workflowId: string;
  modelId: number;
  name: string;
  version: Awaited<ReturnType<typeof readRunVersionData>>;
  trainingResults: TrainingResultsV2;
  selectedEpoch: SelectedEpoch;
}) {
  const modelVersion = await upsertModelVersion({
    modelId,
    name,
    baseModel: version.baseModel,
    uploadType: ModelUploadType.Trained,
    status: ModelStatus.Draft,
    trainedWords: version.trigger ? [version.trigger] : [],
    trainingStatus: TrainingStatus.InReview,
    trainingDetails: version.trainingDetails,
    // Server-owned like the model's (the client meta schema admits neither key): a model can hold
    // versions from several runs, so each version names its own.
    meta: {
      trainingStudioWorkflowId: workflowId,
      trainingStudioModerationApproved: true,
    } satisfies TrainingStudioLink,
  });

  // A placeholder until the archive-studio-training-datasets job replaces its url and size with the
  // run's dataset zip (the studio uploads blobs, never a zip). Meanwhile it carries the run's results
  // for the epoch picker and training readers. Private keeps it off the public files list. The url is
  // the run's own epoch, chosen here, so the client url bound (assertClientFileUrlAllowed) does not apply.
  const placeholder = await createFile({
    name: `${modelVersion.id}_training_data.zip`,
    url: selectedEpoch.modelUrl,
    sizeKB: 0,
    type: 'Training Data',
    visibility: ModelFileVisibility.Private,
    modelVersionId: modelVersion.id,
    metadata: {
      trainingResults,
      selectedEpochUrl: selectedEpoch.modelUrl,
    },
    userId: user.id,
    select: { id: true },
  });
  // Its url is an orchestrator blob the scanner can't fetch, so the scan fallback job would submit
  // it, fail the pre-flight and tombstone it exists=false minutes later anyway. Born in that state,
  // the job never picks it up. Its scan status stays Pending: nothing scanned it.
  await dbWrite.modelFile.update({ where: { id: placeholder.id }, data: { exists: false } });

  return modelVersion;
}

type DraftFromWorkflow = RunDestination & { selectedEpoch: SelectedEpoch | null };

/**
 * One publish entry at a time per run, from the destination lookup through the write: two overlapping
 * page loads (a double click, two tabs) would otherwise both find no draft and each make one.
 */
async function withRunLock<T>(workflowId: string, operation: () => Promise<T>): Promise<T> {
  const result = await withDistributedLock(
    { key: `training-studio:publish-run:${workflowId}`, ttl: 30, maxRetries: 50, autoRenew: true },
    async () => ({ value: await operation() })
  );
  if (!result) throw new Error(`Timed out waiting to publish training run ${workflowId}`);
  return result.value;
}

/**
 * Turn a completed Training Studio orchestrator workflow into a Draft Trained Model + v1 ModelVersion +
 * Training-Data ModelFile, so the user can drop into the main app's publish wizard or generate
 * off the draft. Training Studio trains orchestrator-only (no `ModelVersion` exists), so this reconstructs
 * the minimal chain the wizard/generator require — it does NOT move assets, create a 'Model' file, or
 * publish; the from-orchestrator page finalizes those client-side off the returned `selectedEpoch`.
 *
 * Idempotent per workflow: the first call links the run on the model and its v1, and later calls for
 * the same workflow return the run's existing destination (see `findRunDestination`), which may be a
 * version it was added as, instead of creating a duplicate. `selectedEpoch` is null only on the reuse
 * path — once the blobs expire the draft still resolves, but there is nothing left to finalize.
 *
 * Refuses (BAD_REQUEST) unless the run's training data is approved — on first entry and on re-entry.
 */
export async function createDraftModelFromWorkflow({
  user,
  workflow,
  selectedEpochNumber,
  name,
}: {
  user: SessionUser;
  workflow: Workflow;
  selectedEpochNumber: number;
  name?: string;
}): Promise<DraftFromWorkflow> {
  const { workflowId, trainingResults, selectedEpoch } = await prepareRunPublish({
    user,
    workflow,
    selectedEpochNumber,
  });

  return withRunLock(workflowId, async (): Promise<DraftFromWorkflow> => {
    const existing = await findRunDestination(user.id, workflowId);
    if (existing)
      return { ...existing, selectedEpoch: selectedEpoch?.modelUrl ? selectedEpoch : null };

    assertHasCheckpoint(selectedEpoch);
    const version = await readRunVersionData(user, workflow);
    const { trainingModelType } = version;
    const modelName = truncateModelName(
      name?.trim() || version.defaultName || version.trigger || 'Trained LoRA'
    );

    const model = await upsertModel({
      name: modelName,
      type: ModelType.LORA,
      uploadType: ModelUploadType.Trained,
      status: ModelStatus.Draft,
      userId: user.id,
      nsfw: false,
      poi: false,
      minor: false,
      // The in-app trainer stamps the same category tag at creation; the publish form reads it back as
      // the default category.
      ...(trainingModelType && {
        tagsOnModels: [{ name: trainingModelType.toLowerCase(), isCategory: true }],
      }),
      // Server-owned keys (see SERVER_OWNED_META_KEYS): client meta can't set or clear them. The
      // approval stamp records that this run passed the moderation check at materialization.
      serverMeta: { trainingStudioWorkflowId: workflowId, trainingStudioModerationApproved: true },
    });
    if (!model) throw throwBadRequestError('Could not create the model');

    const modelVersion = await createRunVersion({
      user,
      workflowId,
      modelId: model.id,
      name: 'v1',
      version,
      trainingResults,
      selectedEpoch,
    });

    return {
      modelId: model.id,
      modelVersionId: modelVersion.id,
      target: 'new-model',
      selectedEpoch,
    };
  });
}

/**
 * The owner's models a run can be added to as a new version. Owner only, with no moderator bypass:
 * this writes content onto the caller's own account. A private model takes no added versions
 * (`upsertModelVersion` refuses them), and a model only a moderator may publish can't be finished.
 */
export function studioVersionTargetWhere(userId: number): Prisma.ModelWhereInput {
  return {
    userId,
    type: ModelType.LORA,
    deletedAt: null,
    status: { notIn: constants.modPublishOnlyStatuses },
    mode: null,
    availability: { not: Availability.Private },
  };
}

export function isVersionTargetEligible(model: { meta: unknown }): boolean {
  return !(model.meta as ModelMeta | null)?.cannotPublish;
}

/** `v<n+1>` for n the larger of the model's version count and the highest `v<n>` among their names. */
async function nextVersionName(modelId: number): Promise<string> {
  // primary: names the version about to be written.
  const versions = await dbWrite.modelVersion.findMany({
    where: { modelId },
    select: { name: true },
  });
  const numbered = versions
    .map(({ name }) => /^v(\d+)$/i.exec(name.trim())?.[1])
    .filter((n): n is string => n !== undefined)
    .map(Number);
  return `v${Math.max(versions.length, ...numbered) + 1}`;
}

function refuseTarget(reason: 'model-not-eligible' | 'already-published-elsewhere'): never {
  const message =
    reason === 'model-not-eligible'
      ? 'This training run can only be added to one of your own LoRA models that can still be published.'
      : 'This training run already has a model page or draft on Civitai. Delete it to publish the run somewhere else.';
  throw throwBadRequestError(message, new PublishRefusalError(reason, message));
}

/**
 * Add a completed Training Studio run to one of the caller's own LoRA models as a new Draft Trained
 * version, with the same training links a Studio-born v1 carries: training details, the Training Data
 * placeholder, and the run named in the version's own meta, which the publish gate and the
 * publish back-link read. Like `createDraftModelFromWorkflow`, the from-orchestrator page then moves
 * the epoch and creates the Model file client-side.
 *
 * A run has one live destination: re-entry for the same model returns the version it was already
 * added as, and a run whose draft is elsewhere is refused until that draft is deleted.
 */
export async function createDraftVersionFromWorkflow({
  user,
  workflow,
  selectedEpochNumber,
  modelId,
}: {
  user: SessionUser;
  workflow: Workflow;
  selectedEpochNumber: number;
  modelId: number;
}): Promise<DraftFromWorkflow> {
  const { workflowId, trainingResults, selectedEpoch } = await prepareRunPublish({
    user,
    workflow,
    selectedEpochNumber,
  });

  return withRunLock(workflowId, async (): Promise<DraftFromWorkflow> => {
    const existing = await findRunDestination(user.id, workflowId);
    if (existing) {
      if (existing.modelId !== modelId) refuseTarget('already-published-elsewhere');
      return { ...existing, selectedEpoch: selectedEpoch?.modelUrl ? selectedEpoch : null };
    }

    // primary: the ownership and eligibility check guarding the version write.
    const target = await dbWrite.model.findFirst({
      where: { id: modelId, ...studioVersionTargetWhere(user.id) },
      select: { id: true, meta: true },
    });
    if (!target || !isVersionTargetEligible(target)) refuseTarget('model-not-eligible');

    assertHasCheckpoint(selectedEpoch);
    const version = await readRunVersionData(user, workflow);
    const modelVersion = await createRunVersion({
      user,
      workflowId,
      modelId,
      name: await nextVersionName(modelId),
      version,
      trainingResults,
      selectedEpoch,
    });

    return { modelId, modelVersionId: modelVersion.id, target: 'existing-model', selectedEpoch };
  });
}

/**
 * Link the workflow to its draft model as soon as the draft exists — the studio renders a
 * back-link off `metadata.modelId` before the model is even published. The caller already holds
 * the workflow and the owner's token (the from-orchestrator SSR), so no refetch; no-op when the
 * ids are already stamped, so the idempotent re-entry path costs nothing. Best-effort like
 * `stampWorkflowPublished` — a draft the studio can't link is better than a failed publish entry.
 */
export async function stampWorkflowDraftModel({
  token,
  workflow,
  modelId,
  modelVersionId,
}: {
  token: string;
  workflow: Workflow;
  modelId: number;
  modelVersionId: number;
}): Promise<void> {
  if (!workflow.id) return;
  const meta = (workflow.metadata ?? {}) as Record<string, unknown>;
  if (meta.modelId === modelId && meta.modelVersionId === modelVersionId) return;
  try {
    await updateWorkflow({
      token,
      workflowId: workflow.id,
      metadata: { ...meta, modelId, modelVersionId },
    });
  } catch (error) {
    console.error(
      `stampWorkflowDraftModel failed (workflow ${workflow.id}, model ${modelId}):`,
      error
    );
  }
}

type LinkedRow = {
  row: { modelId: number } | { modelVersionId: number };
  meta: TrainingStudioLink | null | undefined;
};

/**
 * Called by every path that makes a model (or one of its versions) published or public, with the
 * stored model and the ids of the versions it publishes. The model and each of those versions may
 * name a source run in their own meta (a model holds versions from several runs, and a version added
 * to a model that never came from the Studio is linked only on itself); a row naming none is not
 * checked. For each run named:
 *
 * 1. A row naming it carries the approval stamp → passes without reading the workflow. The stamp
 *    records an approval already seen, so a stamped run is not re-checked.
 * 2. The workflow can be read (with the model OWNER's token — a moderator can publish someone else's
 *    model) → it must report an approved status, or this throws; when it does, the stamp is written
 *    on each row naming it (best-effort).
 * 3. The orchestrator returns NOT_FOUND for the workflow, for whatever reason, and there is no stamp →
 *    passes unchecked. Every model and version the publish entries create carries the stamp, so this
 *    only reaches models created before the stamp existed; they are grandfathered.
 *
 * Any other read failure is rethrown, so the publish fails and can be retried rather than going
 * ahead unchecked. Both meta keys it reads are server-only: `SERVER_OWNED_META_KEYS` on the model,
 * and outside the client meta schema on a version. Returns the versions it read, for the publish
 * back-link (`stampPublishedTrainingRuns`).
 */
export async function assertTrainingSourcePublishable({
  modelId,
  meta,
  ownerId,
  callerId,
  versionIds = [],
}: {
  modelId: number;
  meta: ModelMeta | null | undefined;
  ownerId: number;
  callerId: number;
  /** The versions this publish makes published or public; ids of another model's versions are ignored. */
  versionIds?: number[];
}): Promise<{ id: number; meta: unknown }[]> {
  const rows: LinkedRow[] = [{ row: { modelId }, meta }];
  let versions: { id: number; meta: unknown }[] = [];
  if (versionIds.length)
    // primary: the gate decides a publish, and a version created moments ago must not be missed.
    versions = await dbWrite.modelVersion.findMany({
      where: { id: { in: versionIds }, modelId },
      select: { id: true, meta: true },
    });
  for (const version of versions)
    rows.push({
      row: { modelVersionId: version.id },
      meta: version.meta as TrainingStudioLink | null,
    });

  const runs = new Map<string, LinkedRow[]>();
  for (const linked of rows) {
    const workflowId = linked.meta?.trainingStudioWorkflowId;
    if (workflowId) runs.set(workflowId, [...(runs.get(workflowId) ?? []), linked]);
  }

  let token: string | undefined;
  for (const [workflowId, linked] of runs) {
    if (linked.some((r) => r.meta?.trainingStudioModerationApproved === true)) continue;
    token ??= await getOrchestratorToken(ownerId, undefined, {
      bypassCache: callerId !== ownerId,
      // Someone else's run, e.g. a moderator publishing it: the owner's restriction is not theirs.
      allowRestricted: callerId !== ownerId,
    });
    let workflow: Workflow;
    try {
      workflow = await getWorkflow({ token, path: { workflowId } });
    } catch (error) {
      if (error instanceof TRPCError && error.code === 'NOT_FOUND') continue;
      throw error;
    }
    assertTrainingModerationApproved(workflow);
    for (const { row } of linked) await stampTrainingModerationApproved(row);
  }
  return versions;
}

/**
 * Back-link every run this publish made public onto its workflow (`stampWorkflowPublished`), once per
 * run: each published version names its own run, and the model names the run of a draft made before
 * versions carried the link, which back-links to that run's own version (`runVersionOnItsModel`).
 */
export async function stampPublishedTrainingRuns({
  ownerId,
  callerId,
  modelId,
  modelMeta,
  versions,
}: {
  ownerId: number;
  callerId: number;
  modelId: number;
  modelMeta: ModelMeta | null | undefined;
  versions: { id: number; meta: unknown }[];
}): Promise<void> {
  const runs = new Map<string, number | undefined>();
  for (const version of versions) {
    const workflowId = (version.meta as TrainingStudioLink | null)?.trainingStudioWorkflowId;
    if (workflowId && !runs.has(workflowId)) runs.set(workflowId, version.id);
  }
  const modelRun = modelMeta?.trainingStudioWorkflowId;
  if (modelRun && !runs.has(modelRun)) {
    // primary: the publish just wrote these versions.
    const oldestFirst = await dbWrite.modelVersion.findMany({
      where: { modelId },
      select: { id: true, meta: true },
      orderBy: { index: 'desc' },
    });
    runs.set(modelRun, runVersionOnItsModel(oldestFirst, modelRun)?.id);
  }
  for (const [workflowId, modelVersionId] of runs)
    await stampWorkflowPublished({ ownerId, callerId, workflowId, modelId, modelVersionId });
}

/**
 * Back-link a just-published studio-born model onto its source workflow: merge
 * `{ published, modelId, modelVersionId }` into the workflow's metadata, which is the studio's only
 * datastore — its run list flips the run to `published` and links the model page off these fields.
 * The orchestrator replaces metadata wholesale on update, hence the read-merge-write.
 *
 * Best-effort by contract: the model is already public when this runs, so an unreachable
 * orchestrator must not fail the publish — log and move on. Token is minted for the model OWNER
 * (a moderator can publish someone else's model), with the cross-user cache bypass when the two differ.
 */
export async function stampWorkflowPublished({
  ownerId,
  callerId,
  workflowId,
  modelId,
  modelVersionId,
}: {
  ownerId: number;
  callerId: number;
  workflowId: string;
  modelId: number;
  modelVersionId?: number;
}): Promise<void> {
  try {
    const token = await getOrchestratorToken(ownerId, undefined, {
      bypassCache: callerId !== ownerId,
      allowRestricted: callerId !== ownerId,
    });
    const workflow = await getWorkflow({ token, path: { workflowId } });
    const metadata = {
      ...((workflow?.metadata ?? {}) as Record<string, unknown>),
      published: true,
      modelId,
      ...(modelVersionId != null && { modelVersionId }),
    };
    await updateWorkflow({ token, workflowId, metadata });
  } catch (error) {
    console.error(
      `stampWorkflowPublished failed (workflow ${workflowId}, model ${modelId}):`,
      error
    );
  }
}
