import { Air, type KohyaTrainingInput } from '@civitai/orchestration-client';
import type {
  AiToolkitTrainingInput,
  Workflow,
  WorkflowStatus,
  WorkflowStepQueuePosition,
} from '@civitai/orchestration-client';
import {
  TRAINING_REVIEW_COPY,
  trainingHeldSince,
  trainingReviewState,
} from '@civitai/shared/training-review';
import { slugify } from '$lib/slug';
import { extOfAir } from '$lib/media';
import {
  cardByAirEcosystem,
  cardByEcosystem,
  cardByType,
  findByAir,
  isMedia,
  mediaCount,
  versionSuffix,
  type Media,
} from './trainingModels';
import type { Callbackless } from '$lib/workflow-redaction';

type FetchedWorkflow = Callbackless<Workflow>;

/** Tags every training workflow carries. `TRAINING_TAG` mirrors the main app's
 * `TRAINING_WORKFLOW_TAG`; `CIVITAI_TAG` is the platform namespace. The main app's queryWorkflows
 * *wrapper* prepends `civitai`, but the raw `@civitai/orchestration-client` call this app uses does not, so the
 * query must pass both explicitly. */
export const TRAINING_TAG = 'training';
export const CIVITAI_TAG = 'civitai';
/** Marks a free auto-label workflow. These share the training tags but are NOT trainings — the list and
 *  detail mappers drop them so they don't show up as runs. */
export const AUTO_LABEL_TAG = 'auto-label';

/** Version stamped into `Workflow.metadata` by the write path and read back here. Bump when the
 * `TrainingStudioMeta` shape changes incompatibly; the reader degrades field-by-field regardless. */
export const META_VERSION = 1;

/** `base` for a run no catalog lookup could place. */
export const UNKNOWN_BASE = 'Training run';

/** A pick-able generation blob, as returned by `/api/generations`. Declared here (not on the server
 *  helper) so the route, `listGenerations`, and the picker share one contract across the network boundary. */
export interface GenerationItem {
  blobId: string;
  /** Full blob URL — seeds the dataset (auto-label media + training reference). */
  url: string;
  /** Resized preview for the grid thumbnail; falls back to `url`. */
  previewUrl: string;
  nsfwLevel?: string;
}

/** A run's coarse lifecycle as shown on the My-trainings list. `published` is an app-level
 * fact we store in the workflow metadata, not an orchestrator status. `review`, `rejected` and
 * `unreviewed` come from the training step's review state, which the workflow status doesn't show. */
export type RunState =
  | 'ready'
  | 'training'
  | 'review'
  | 'published'
  | 'rejected'
  | 'unreviewed'
  | 'failed';

/** A `civitai-badge` intent, plus `neutral` for the grey states the kit has no intent for. */
export type RunStateIntent = 'info' | 'success' | 'warning' | 'error' | 'neutral';

export interface RunStateBadgeStyle {
  label: string;
  cls: string;
  dot: string;
  intent: RunStateIntent;
  pulse?: boolean;
}

/** Badge presentation per run state, shared by the My-trainings list and the run detail page so the
 * two can't drift when a state is added or recolored. */
export const RUN_STATE_BADGE: Record<RunState, RunStateBadgeStyle> = {
  ready: {
    label: 'Ready',
    cls: 'text-emerald-400 bg-emerald-500/15',
    dot: 'bg-emerald-400',
    intent: 'success',
  },
  training: {
    label: 'Training',
    cls: 'text-primary bg-primary/15',
    dot: 'bg-primary',
    intent: 'info',
    pulse: true,
  },
  review: {
    label: TRAINING_REVIEW_COPY.pendingLabel,
    cls: 'text-buzz bg-buzz/15',
    dot: 'bg-buzz',
    intent: 'warning',
  },
  published: {
    label: 'Published',
    cls: 'text-emerald-400 bg-emerald-500/15',
    dot: 'bg-emerald-400',
    intent: 'success',
  },
  rejected: {
    label: TRAINING_REVIEW_COPY.notApprovedLabel,
    cls: 'text-red-400 bg-red-500/15',
    dot: 'bg-red-400',
    intent: 'error',
  },
  unreviewed: {
    label: TRAINING_REVIEW_COPY.unreviewedLabel,
    cls: 'text-dark-1 bg-dark-4',
    dot: 'bg-dark-2',
    intent: 'neutral',
  },
  failed: {
    label: 'Failed',
    cls: 'text-red-400 bg-red-500/15',
    dot: 'bg-red-400',
    intent: 'error',
  },
};

/** Why a `training` run hasn't started training: waiting for a worker, or a worker is still fetching
 *  the base model. */
export type TrainingWaiting = 'queued' | 'preparing';

/** Static dot: nothing is progressing yet. */
const WAITING_BADGE: Record<TrainingWaiting, RunStateBadgeStyle> = {
  queued: { label: 'Queued', cls: 'text-dark-1 bg-dark-4', dot: 'bg-primary', intent: 'neutral' },
  preparing: {
    label: 'Preparing',
    cls: 'text-dark-1 bg-dark-4',
    dot: 'bg-primary',
    intent: 'neutral',
  },
};

export const runStateBadge = (state: RunState, waiting?: TrainingWaiting) =>
  waiting ? WAITING_BADGE[waiting] : RUN_STATE_BADGE[state];

/** Runs that ended without training: no weights, nothing to cancel. */
const ENDED_UNTRAINED: ReadonlySet<RunState> = new Set(['failed', 'rejected', 'unreviewed']);

export interface TrainingRow {
  /** Orchestrator workflow id — the handle for reconnect/open. Absent only for sample rows. */
  workflowId?: string;
  createdAt?: string;
  name: string;
  base: string;
  /** The model family without the version (`SDXL`, not `SDXL · Pony`), for the base filter. */
  baseFamily: string;
  code: string;
  state: RunState;
  sub: string;
  /** 0 when unknown (a running workflow whose step progress we haven't read); the list then
   * shows an indeterminate bar rather than a misleading percentage. */
  progressPct: number;
  progress: string;
  waiting?: TrainingWaiting;
  /** Real sample URLs from a finished run's last epoch (the list shows these instead of the gradient
   * placeholders). Empty until a run produces samples. */
  sampleUrls: string[];
  /** The run's media — image / video / audio. Drives sample rendering and the reuse picker's same-media filter. */
  media: Media;
  /** Convenience: video-model samples are `<video>`, not `<img>`. */
  isVideo: boolean;
  /** A Civitai model version reads this run's epoch blobs: a studio draft/published model
   *  (`meta.modelId`) or a main-app trainer run, which is created from its ModelVersion. */
  hasModel: boolean;
}

/** Whether the list offers Delete. A training run is excluded because deleting it is a cancel, and
 *  the orchestrator only refunds work that hasn't started. */
export function canDeleteRun(row: Pick<TrainingRow, 'state' | 'hasModel'>): boolean {
  return (row.state === 'ready' || ENDED_UNTRAINED.has(row.state)) && !row.hasModel;
}

function workflowHasModel(w: FetchedWorkflow, meta: TrainingStudioMeta): boolean {
  return (
    typeof meta.modelId === 'number' ||
    (w.tags ?? []).some((t) => t.startsWith('modelVersion:')) ||
    (w.steps ?? []).some(
      (s) => (s.metadata as { modelFileId?: unknown } | null | undefined)?.modelFileId != null
    )
  );
}

/**
 * Training-studio's own state, stored in `Workflow.metadata` since there is no DB. The write
 * path (Start, a later slice) stamps this; the list reads it back. Every field is optional so a
 * partially-written or foreign workflow degrades to a rendered row rather than throwing.
 */
export interface TrainingStudioMeta {
  v?: number;
  name?: string;
  media?: Media;
  loraType?: string;
  /** Base-model card `type` (e.g. `flux`) — resolved to name/code via the model catalog. */
  cardType?: string;
  versionKey?: string;
  imageCount?: number;
  trigger?: string;
  /** Set once the user publishes a public model page off this workflow. */
  published?: boolean;
  /** The run's model/version on Civitai — stamped by the main app when the DRAFT is created
   *  (publish entry) and re-stamped alongside `published`, so the run links its model page at
   *  either stage. */
  modelId?: number;
  modelVersionId?: number;
  /** Lineage of a "train further" run: the run it continued from and the checkpoint it forked at.
   *  Stamped by the continuation submit; absent on fresh runs and on continuations submitted
   *  before lineage shipped. */
  sourceWorkflowId?: string;
  sourceEpoch?: number;
  /** Dataset images the upload scan rated R or above, stamped at submit. A positive count lets "train
   *  further" skip re-rating the dataset; 0 or absent is re-checked. */
  matureCount?: number;
  /** See `CLIP_SKIP_AS_SENT` in `@civitai/shared/training-kohya-replay`. */
  clipSkipAsSent?: true;
}

const STATE_BY_STATUS: Record<WorkflowStatus, RunState> = {
  unassigned: 'training',
  preparing: 'training',
  scheduled: 'training',
  processing: 'training',
  succeeded: 'ready',
  failed: 'failed',
  canceled: 'failed',
  expired: 'failed',
};

/** Missing fields are valid when reading older or foreign workflows. */
type TrainingStepInput = Partial<
  Omit<AiToolkitTrainingInput, 'engine' | 'ecosystem' | 'optimizerType' | 'lrScheduler'>
> &
  Partial<
    Omit<
      KohyaTrainingInput,
      'engine' | 'trainingData' | 'samples' | 'optimizerType' | 'lrScheduler'
    >
  > & {
    engine?: string;
    ecosystem?: string;
    optimizerType?: AiToolkitTrainingInput['optimizerType'] | KohyaTrainingInput['optimizerType'];
    lrScheduler?: AiToolkitTrainingInput['lrScheduler'] | KohyaTrainingInput['lrScheduler'];
    /** Base checkpoint AIR, when the run pinned one. */
    model?: string;
    modelVariant?: string;
    version?: string;
    resolution?: number | null;
    /** SD-family only. */
    minSnrGamma?: number | null;
    /** The fixed sample prompts (usually 3). Each epoch generates one image per prompt, positionally. */
    samples?: { prompts?: string[]; sourceImages?: string[]; negativePrompt?: string | null };
    /** The dataset the run trained on — blob-backed items (a blob `air`/key + its caption). Older or Flux.2
     *  runs may carry a zip URL instead, in which case there are no per-image items to show. */
    trainingData?: {
      type?: string;
      items?: Array<{ air?: string; caption?: string; path?: string }>;
    };
    /** An edit LoRA: `trainingData.items` are before/after pairs placed by `path`. */
    isEditTraining?: boolean;
    /** Legacy `imageResourceTraining` runs: the zip dataset's image count. */
    trainingDataImagesCount?: number;
    /** Legacy `imageResourceTraining` runs: the sample prompts as submitted. */
    samplePrompts?: string[];
  };
/** The weights-blob half of an epoch entry in the training step's output. `id` is the blob's
 *  orchestrator key — the handle continue/generate reference the checkpoint by (as a blob AIR);
 *  `url` is a signed download link. Shared with train-core so "does this epoch have usable weights,
 *  and by what key" (`epochModelKey`) can't fork between the generate hand-off and `continueFrom`. */
export interface EpochModelOutput {
  id?: string;
  url?: string | null;
  available?: boolean;
  /** Weights size in bytes. Only the legacy shape carries one (`blobSize`); the ai-toolkit
   *  `training` shape's blobs have no size field, so this stays undefined there. */
  size?: number | null;
}

export const epochModelKey = (model: EpochModelOutput | undefined): string | undefined =>
  model?.available && typeof model.id === 'string' ? model.id : undefined;

/** One epoch entry in a training step's output, in either shape the orchestrator produces:
 *  the ai-toolkit `training` shape (`model` + `samples`, with blob ids and availability flags), or
 *  the legacy `imageResourceTraining` shape the main-app/old-trainer runs carry (`blobUrl`/`blobSize`
 *  + `sampleImages` URL strings — no availability flags and no blob ids). Mirrors the two branches of
 *  the main app's `mapWorkflowToTrainingResultsV2` (publish-from-workflow.ts). */
interface TrainingEpochOutput {
  epochNumber?: number;
  model?: EpochModelOutput;
  samples?: Array<{ id?: string; url?: string | null; available?: boolean }>;
  /** Tail-able live trace of this epoch's job (present only when the run requested tracing). */
  traceUrl?: string | null;
  blobUrl?: string | null;
  blobSize?: number | null;
  sampleImages?: Array<string | null>;
}

/** The epoch's weights blob across both shapes. A legacy `blobUrl` is downloadable but has no blob
 *  id, so `epochModelKey` stays undefined and key-needing affordances (generate, train further)
 *  degrade away while download keeps working. */
const epochModel = (e: TrainingEpochOutput): EpochModelOutput | undefined =>
  e.model ??
  (typeof e.blobUrl === 'string' && e.blobUrl
    ? { url: e.blobUrl, available: true, size: e.blobSize }
    : undefined);

const epochSamples = (
  e: TrainingEpochOutput
): Array<{ id?: string; url?: string | null; available?: boolean }> =>
  e.samples ??
  (e.sampleImages ?? [])
    .filter((u): u is string => typeof u === 'string' && u.length > 0)
    .map((url) => ({ url, available: true }));

interface TrainingStepOutput {
  epochs?: TrainingEpochOutput[];
  /** The review gate's state; the workflow stays `processing` while it holds the run. */
  moderationStatus?: string;
  /** Legacy `imageResourceTraining` runs echo the input's `samplePrompts` here. */
  sampleImagesPrompts?: string[];
}

/** Overlay the review gate on the status-derived state: a held run reads as pending review rather
 *  than training, and a run that ended at the gate reads as such rather than as a crash. Mirrors the
 *  main app's mapping (workflow-state.ts): a rejection on an expired workflow means it timed out. */
function reviewedState(
  byStatus: RunState | undefined,
  status: WorkflowStatus,
  moderationStatus: unknown
): RunState | undefined {
  const review = trainingReviewState(moderationStatus);
  if (!byStatus || !review) return byStatus;
  if (status === 'expired') return 'unreviewed';
  if (review === 'rejected') return 'rejected';
  return byStatus === 'training' ? 'review' : byStatus;
}

/**
 * Shared read of a workflow's `training` step + base-model resolution, used by both the list row and the
 * detail. Data comes from the step (base model from its `air`/`ecosystem`, epochs from its output) plus our
 * own `TrainingStudioMeta` when present — existing (main-app-created) runs carry no metadata, so the step is
 * the source. `state` is undefined for a status we can't map; callers drop the workflow.
 */
function resolveWorkflow(w: FetchedWorkflow) {
  const meta = (w.metadata ?? {}) as TrainingStudioMeta;
  // `status` is typed non-null but the orchestrator can omit it on a run mid-transition (the main app's
  // read paths guard `!workflow.status`), so an unmapped status yields no state and the caller drops it.
  const step =
    w.steps?.find((s) => (s as { $type?: string }).$type === 'training') ??
    w.steps?.find((s) => (s as { $type?: string }).$type === 'imageResourceTraining') ??
    w.steps?.[0];
  const rawInput = ((step as { input?: TrainingStepInput } | undefined)?.input ??
    {}) as TrainingStepInput;
  const input: TrainingStepInput =
    rawInput.engine === 'kohya'
      ? {
          ...rawInput,
          ecosystem: rawInput.model ? Air.parseSafe(rawInput.model)?.ecosystem : undefined,
          epochs: rawInput.maxTrainEpochs,
          batchSize: rawInput.trainBatchSize,
          lr: rawInput.unetLR,
          textEncoderLr: rawInput.textEncoderLR,
          shuffleTokens: rawInput.shuffleCaption,
        }
      : rawInput;
  const output = ((step as { output?: TrainingStepOutput } | undefined)?.output ??
    {}) as TrainingStepOutput;
  const state: RunState | undefined = meta.published
    ? 'published'
    : reviewedState(STATE_BY_STATUS[w.status], w.status, output.moderationStatus);
  // The orchestrator's 0–1 estimate of overall step progress (refreshed on each job event); the general
  // "how far along" the run is, independent of the per-epoch checkpoints.
  const rate = (step as { estimatedProgressRate?: number | null } | undefined)
    ?.estimatedProgressRate;
  const progress = typeof rate === 'number' ? Math.max(0, Math.min(1, rate)) : undefined;
  const queueStep = step as
    | { status?: WorkflowStatus; queuePosition?: WorkflowStepQueuePosition | null }
    | undefined;
  const queue =
    state === 'training'
      ? trainingQueue(queueStep?.status ?? w.status, queueStep?.queuePosition)
      : undefined;
  const waiting: TrainingWaiting | undefined = queue && (queue.preparing ? 'preparing' : 'queued');

  // Base model: the exact `air` the run trained on, else the card the user picked (metadata), else
  // the step's ecosystem. cardType must beat the ecosystem fallback: several cards share an
  // ecosystem (Illustrious/Pony/a custom checkpoint are all `sdxl`), so ecosystem-first showed
  // every one of them as "SDXL" instead of the base the run actually trained on.
  // A card that shares a checkpoint with another (Flux.2 Klein Edit) is only told apart by the card
  // the run recorded, so a recorded card that lists this AIR wins over the first catalog match.
  const metaCard = meta.cardType ? cardByType(meta.cardType) : undefined;
  const metaVersion = input.model
    ? metaCard?.versions.find((v) => v.air === input.model)
    : undefined;
  const byAir = metaVersion
    ? { card: metaCard!, version: metaVersion }
    : input.model
    ? findByAir(input.model)
    : undefined;
  const card =
    byAir?.card ??
    (meta.cardType ? cardByType(meta.cardType) : undefined) ??
    (input.ecosystem ? cardByEcosystem(input.ecosystem) : undefined) ??
    (input.model ? cardByAirEcosystem(input.model) : undefined);
  const version = byAir?.version ?? card?.versions.find((v) => v.key === meta.versionKey);

  return {
    meta,
    state,
    input,
    output,
    progress,
    queue,
    waiting,
    startedAt: (step as { startedAt?: string | null } | undefined)?.startedAt ?? undefined,
    completedAt: (step as { completedAt?: string | null } | undefined)?.completedAt ?? undefined,
    // The studio stamps the chosen media, so it wins over the card; the 'image' default is only for a
    // foreign run no catalog lookup could place.
    media: isMedia(meta.media) ? meta.media : card?.media ?? 'image',
    base: card
      ? `${card.name}${
          versionSuffix(card.name, version?.label)
            ? ` · ${versionSuffix(card.name, version?.label)}`
            : ''
        }`
      : UNKNOWN_BASE,
    baseFamily: card?.name ?? 'Other',
    code: card?.code ?? '??',
    // TODO(write-path): main-app runs carry no name tag, so we show the trigger word or a fallback. The
    // Start slice should stamp a `name` (and a `name:<slug>` workflow tag) so runs are titled properly.
    name: meta.name || meta.trigger || input.triggerWord || 'Untitled training',
  };
}

/** Whole-run progress 0–100: finished checkpoints plus the current epoch's fraction, over the plan. The
 *  orchestrator's `estimatedProgressRate` is PER-EPOCH (0→1 within the current epoch), so used raw it reads
 *  as far more done than the run is — fold it into the completed count instead. Shared by the overview card
 *  and the detail page so the two can't disagree. */
export function overallProgressPct(
  completedEpochs: number,
  plannedEpochs: number | undefined,
  rate: number | undefined
): number {
  const r = typeof rate === 'number' ? Math.max(0, Math.min(1, rate)) : 0;
  if (plannedEpochs && plannedEpochs > 0)
    return Math.min(100, Math.round(((completedEpochs + r) / plannedEpochs) * 100));
  return typeof rate === 'number' ? Math.round(r * 100) : 0;
}

/** An epoch that has produced something (a finished checkpoint or a sample). The single predicate
 *  behind every "checkpoint N" counter AND the detail's epoch list — stated once so the list row
 *  and the detail page can't disagree about how many checkpoints exist. */
const epochHasOutput = (e: TrainingEpochOutput): boolean => {
  const model = epochModel(e);
  return Boolean(
    (model?.available && model.url) || epochSamples(e).some((s) => s.available && s.url)
  );
};

/** Epochs that have produced something — the "N complete" count. */
function completedEpochCount(epochs: TrainingStepOutput['epochs']): number {
  return (epochs ?? []).filter(epochHasOutput).length;
}

/** Map one orchestrator workflow to a My-trainings row. Returns null for a workflow we can't place. */
export function workflowToRow(w: FetchedWorkflow): TrainingRow | null {
  if (!w.id || w.tags?.includes(AUTO_LABEL_TAG)) return null;
  const {
    meta,
    state,
    input,
    output,
    base,
    baseFamily,
    code,
    name,
    media,
    progress: progressRate,
    waiting,
  } = resolveWorkflow(w);
  if (!state) return null;

  const epochCount = output.epochs?.length ?? input.epochs;
  const parts: string[] = [];
  if (typeof meta.imageCount === 'number') parts.push(mediaCount(meta.imageCount, media));
  if (epochCount) parts.push(`${epochCount} epochs`);
  if (meta.loraType) parts.push(meta.loraType);

  // Thumbnails: up to 4 sample images, newest epoch first (only `available` blobs carry a URL). A single
  // epoch often has fewer than 4, so we fill from the most recent epochs backward.
  const sampleUrls: string[] = [];
  for (const epoch of [...(output.epochs ?? [])].reverse()) {
    for (const s of epochSamples(epoch)) {
      if (sampleUrls.length >= 4) break;
      if (s.available && typeof s.url === 'string') sampleUrls.push(s.url);
    }
    if (sampleUrls.length >= 4) break;
  }

  const completedEpochs = completedEpochCount(output.epochs);

  return {
    workflowId: w.id,
    createdAt: w.createdAt,
    name,
    base,
    baseFamily,
    code,
    state,
    sub: parts.join(' · '),
    progressPct: overallProgressPct(completedEpochs, input.epochs ?? undefined, progressRate),
    // COMPLETED checkpoints, starting at 0/N — the main site's counter shape ("Progress: 0/10"),
    // and what the detail header shows; "epoch N+1" read as one already done.
    progress:
      waiting === 'preparing'
        ? 'preparing the base model'
        : waiting
        ? 'waiting for a trainer'
        : state === 'training'
        ? input.epochs
          ? `checkpoint ${completedEpochs} / ${input.epochs}`
          : w.status
        : '',
    waiting,
    sampleUrls,
    media,
    isVideo: media === 'video',
    hasModel: workflowHasModel(w, meta),
  };
}

/** One epoch/checkpoint of a finished run, for the detail screen. */
export interface TrainingDetailEpoch {
  /** Stable within a run — the loop key and the selection identity. `number` alone isn't safe: its
   * `?? 0` fallback collapses numberless epochs, so we suffix the array position. */
  id: string;
  number: number;
  /** One entry PER PROMPT, index-aligned to `TrainingDetail.prompts` — so `samples[i]` is this epoch's
   * image for `prompts[i]`. `null` where that prompt's image is missing/unavailable for this epoch. */
  samples: (string | null)[];
  /** The trained weights blob (a signed URL), when the epoch produced an available one. */
  modelUrl?: string;
  /** The weights blob's orchestrator key — with the run's ecosystem it forms the epoch's LoRA blob
   *  AIR (train-core's `loraBlobAir`) for the generate hand-off. */
  modelKey?: string;
  /** Weights file size in bytes, when the payload carries one (legacy runs only — see
   *  EpochModelOutput.size). */
  sizeBytes?: number;
}

/** One dataset image the run trained on: the blob reference (resolved to a viewable URL through the
 *  dataset-blob proxy) and the caption/tags it was labeled with. */
export interface DatasetItem {
  air: string;
  caption: string;
  /** Edit runs only: where the item sat in the pair layout — `control_1/<name>` for a starting image,
   *  `main/<name>` for its result (see `pairItems`). */
  path?: string;
}

/** Training-step input keys the settings export leaves out: the dataset (signed blob URLs), the
 *  sample block and a legacy run's `samplePrompts` (exported as `samplePrompts` + `training.samples`),
 *  the trace transport mode and the orchestrator's pricing readouts. Everything else on the input is exported as-is, so engine-specific
 *  keys (a main-app kohya run's `unetLR`, `maxTrainEpochs`, `clipSkip`, …) aren't dropped. */
const SETTINGS_EXCLUDED_INPUT_KEYS = new Set([
  'trainingData',
  // A blob reference to another run's weights.
  'continueFrom',
  'samples',
  'samplePrompts',
  'trace',
  'storageBuzzPerEpoch',
  'usesStepPricing',
]);

/** A URL with a query string is a signed link (a dataset blob, a sample image), not a setting. A
 *  field the list above doesn't know yet can carry one, so any value holding such a URL stays out. */
const SIGNED_URL = /https?:\/\/[^\s"]*\?/;

/** A run's effective configuration, read off the workflow's training step — never rebuilt from UI
 *  defaults. */
export interface TrainingSettingsExport {
  workflowId: string;
  name: string;
  createdAt: string;
  /** The base model the run trained on, as the Studio labels it: the card name plus any version
   *  suffix (e.g. `SDXL · Standard`). */
  base: string;
  media: Media;
  /** Our own Select-step choices, when the run was started here (absent on main-app runs). */
  loraType?: string;
  cardType?: string;
  versionKey?: string;
  /** "Train further" lineage: the run and checkpoint this one continued from. */
  sourceWorkflowId?: string;
  sourceEpoch?: number;
  imageCount: number;
  samplePrompts: string[];
  negativePrompt?: string;
  /** The training step's input minus `SETTINGS_EXCLUDED_INPUT_KEYS`, with `samples` reduced to its
   *  generation settings (`cfgScale`, `strength`, …). Keys are the orchestrator's own names (`lr`,
   *  `optimizerType`, …), not the form's. `defaultSteps` and `maxBatchSize` are the orchestrator's
   *  resolved step budget (used when neither `steps` nor `epochs` is set) and batch-size cap. */
  training: Record<string, unknown>;
}

/** One epoch's trace stream. `done` once that epoch's weights have landed, i.e. its trace is complete. */
export interface EpochTrace {
  epoch: number;
  url: string;
  done: boolean;
}

/** The epoch training now, or -1 once every epoch is done. The orchestrator pre-creates ALL epoch entries
 *  up front, each with a traceUrl, and marks them done as weights land — so it's the LOWEST-numbered one
 *  without finished weights. Later epochs' traces aren't written until their turn. */
export const liveTraceIndex = (traces: EpochTrace[]) => traces.findIndex((t) => !t.done);

/** A training step that hasn't started training: waiting for a worker, or a worker fetching the base
 *  model. The workflow is already `training` then, but the trace stays empty until training starts,
 *  which can take hours when the trainers are busy. */
export interface TrainingQueue {
  /** The worker's resources (the base model) are downloading, rather than the job waiting its turn. */
  preparing: boolean;
  /** Jobs ahead of this one. */
  precedingJobs?: number;
  estimatedStartAt?: string;
  /** No worker can take the job right now (`queuePosition.support === 'unavailable'`). */
  noWorker: boolean;
}

const WAITING_STATUSES = new Set<WorkflowStatus>(['unassigned', 'preparing', 'scheduled']);

function trainingQueue(
  status: WorkflowStatus | undefined,
  position: WorkflowStepQueuePosition | null | undefined
): TrainingQueue | undefined {
  if (!status || !WAITING_STATUSES.has(status)) return undefined;
  return {
    preparing: status === 'preparing',
    ...(typeof position?.precedingJobs === 'number' && { precedingJobs: position.precedingJobs }),
    ...(position?.estimatedStartAt && { estimatedStartAt: position.estimatedStartAt }),
    noWorker: position?.support === 'unavailable',
  };
}

/** A waiting run's panel copy. An estimated start already in the past is dropped: it reads as a
 *  promise the queue has broken, and the orchestrator re-estimates on the next poll. */
export function queueLines(queue: TrainingQueue, now: Date): { title: string; details: string[] } {
  const details: string[] = [];
  // A preparing run already has its trainer, so queue-position lines no longer apply to it.
  if (!queue.preparing) {
    if (queue.noWorker) details.push('Every trainer that can run this model is busy right now.');
    const ahead = queue.precedingJobs ?? 0;
    if (ahead > 0) details.push(`${ahead} training${ahead === 1 ? '' : 's'} ahead of yours.`);
  }
  const start = queue.estimatedStartAt ? new Date(queue.estimatedStartAt) : null;
  if (start && start.getTime() > now.getTime()) {
    const sameDay = start.toDateString() === now.toDateString();
    const at = start.toLocaleString(undefined, {
      ...(!sameDay && { weekday: 'short' }),
      hour: 'numeric',
      minute: '2-digit',
    });
    details.push(`Estimated start: ${at}.`);
  }
  return {
    title: queue.preparing ? 'Getting the base model ready' : 'Queued — waiting for a free trainer',
    details,
  };
}

/** A single training run's detail, for the Open screen. */
export interface TrainingDetail {
  workflowId: string;
  name: string;
  base: string;
  code: string;
  state: RunState;
  waiting?: TrainingWaiting;
  createdAt: string;
  /** While held for review: when the hold began, the clock for offering a support ticket. */
  heldSince?: string;
  /** When the training step started running — with `completedAt` it gives the run's wall-clock
   *  duration. Absent on runs whose step carries no start date. */
  startedAt?: string;
  /** When the training step finished — the anchor for the 30-day retention countdown. Absent while
   *  running and on runs whose step carries no completion date (retention then anchors at createdAt,
   *  which can only warn early, never late). */
  completedAt?: string;
  /** The training step's orchestrator ecosystem (e.g. `sdxl`) — what an epoch's blob AIR is scoped
   *  by. Absent on runs whose step carries none (older main-app runs). */
  ecosystem?: string;
  /** The training engine (`kohya` / `ai-toolkit`) — picks the time-estimate rate. */
  engine?: string;
  /** Sample media type — drives how samples render (image tiles, `<video>`, or a full-width `<audio>` card). */
  media: Media;
  /** Convenience: video-model samples are `<video>`. */
  isVideo: boolean;
  /** The fixed sample prompts (usually 3). Rows of the compare grid; captions for each epoch's images. */
  prompts: string[];
  /** The input images an edit run's samples were rendered from, index-aligned to `prompts`. Absent on
   *  text-only runs. */
  sourceImages?: string[];
  /** The requested checkpoint count, for a "N of M" progress readout while training. */
  plannedEpochs?: number;
  /** Overall step progress, 0–1 (the orchestrator's estimate) — the general "how far along" the run is. */
  progress?: number;
  /** The currently-training epoch's tail-able trace stream (step progress + logs), when tracing is on.
   *  Absent unless a run is mid-epoch. */
  liveTraceUrl?: string;
  /** Set while the training step waits for a worker; absent once it runs. */
  queue?: TrainingQueue;
  /** Every epoch's trace, in epoch order. Empty when the run didn't request tracing. */
  traces: EpochTrace[];
  /** Only epochs that have actually produced content (a sample or downloadable weights). A still-training
   *  run's not-yet-produced epochs are excluded, so the page shows a processing state rather than empty cards. */
  epochs: TrainingDetailEpoch[];
  /** The images the run trained on, with their captions. Empty for runs whose dataset isn't blob-backed. */
  dataset: DatasetItem[];
  /** "Train further" lineage (see TrainingStudioMeta): the run this one continued from, when known. */
  sourceWorkflowId?: string;
  sourceEpoch?: number;
  /** The run's model on Civitai — draft or published (see TrainingStudioMeta.modelId); drives the
   *  model-page link. `modelVersionId` is the run's own version (on a model the run was added to, not
   *  the first); for a draft made before versions carried the link, it can be another version. */
  modelId?: number;
  modelVersionId?: number;
  settings: TrainingSettingsExport;
}

/** How many pairs an edit run's dataset holds: one result (`main/…`) per pair. */
export const editPairCount = (dataset: DatasetItem[]): number =>
  dataset.filter((i) => i.path?.startsWith('main/')).length;

/** Map one workflow (fetched by id) to the detail screen's shape. Null if we can't place it. */
export function workflowToDetail(w: FetchedWorkflow): TrainingDetail | null {
  if (!w.id || w.tags?.includes(AUTO_LABEL_TAG)) return null;
  const {
    meta,
    input,
    state,
    waiting,
    output,
    media,
    base,
    code,
    name,
    progress,
    queue,
    startedAt,
    completedAt,
  } = resolveWorkflow(w);
  if (!state) return null;

  const prompts =
    [input.samples?.prompts, output.sampleImagesPrompts, input.samplePrompts].find(
      (p) => p?.length
    ) ?? [];
  // Number of image slots per epoch = the prompt count (each prompt yields one image). Fall back to the
  // widest observed sample array when a run carries no prompt list.
  const slots =
    prompts.length || Math.max(0, ...(output.epochs ?? []).map((e) => epochSamples(e).length));

  // Only epochs that produced content (epochHasOutput, the counters' predicate) — a just-started
  // run renders as a "training underway" state rather than N empty checkpoint cards.
  const epochs: TrainingDetailEpoch[] = (output.epochs ?? [])
    .filter(epochHasOutput)
    .map((e, idx) => {
      const raw = epochSamples(e);
      const model = epochModel(e);
      return {
        id: `${e.epochNumber ?? 'x'}-${idx}`,
        // Match the main-app publish/generate bridge's `?? -1` fallback so a (pathological) numberless
        // epoch resolves to the same key on both sides — otherwise the deep link's `epoch=0` misses the
        // server's `-1` and it silently targets a different checkpoint.
        number: e.epochNumber ?? -1,
        samples: Array.from({ length: slots }, (_, i) => {
          const s = raw[i];
          return s?.available && typeof s.url === 'string' ? s.url : null;
        }),
        modelUrl: model?.available && typeof model.url === 'string' ? model.url : undefined,
        modelKey: epochModelKey(model),
        sizeBytes: typeof model?.size === 'number' ? model.size : undefined,
      };
    });

  const traces: EpochTrace[] = [...(output.epochs ?? [])]
    .sort((a, b) => (a.epochNumber ?? Infinity) - (b.epochNumber ?? Infinity))
    .flatMap((e) =>
      typeof e.traceUrl === 'string' && e.traceUrl
        ? [{ epoch: e.epochNumber ?? -1, url: e.traceUrl, done: !!epochModel(e)?.available }]
        : []
    );
  const liveTraceUrl = traces[liveTraceIndex(traces)]?.url;

  // An edit run's items keep their pair path. Without one on every item the halves can't be paired
  // up again, and offered as plain images its starting images would be retrained as such — so none.
  const isEdit = input.isEditTraining === true;
  const items = input.trainingData?.items ?? [];
  const pairable = !isEdit || items.every((i) => typeof i.path === 'string' && i.path.length > 0);
  const dataset: DatasetItem[] = (pairable ? items : [])
    .filter(
      (i): i is { air: string; caption?: string; path?: string } =>
        typeof i.air === 'string' && i.air.length > 0
    )
    .map((i) => ({
      air: i.air,
      caption: i.caption ?? '',
      ...(isEdit && typeof i.path === 'string' ? { path: i.path } : {}),
    }));
  const trainedCount = isEdit ? editPairCount(dataset) : dataset.length;

  const sourceWorkflowId =
    typeof meta.sourceWorkflowId === 'string' && meta.sourceWorkflowId
      ? meta.sourceWorkflowId
      : undefined;
  const sourceEpoch = typeof meta.sourceEpoch === 'number' ? meta.sourceEpoch : undefined;
  const training: TrainingSettingsExport['training'] = {};
  for (const [key, value] of Object.entries(input)) {
    if (
      value !== undefined &&
      value !== null &&
      !SETTINGS_EXCLUDED_INPUT_KEYS.has(key) &&
      !SIGNED_URL.test(JSON.stringify(value))
    )
      training[key] = value;
  }
  const samples = Object.fromEntries(
    Object.entries(input.samples ?? {}).filter(
      ([key, value]) =>
        value !== undefined &&
        value !== null &&
        key !== 'prompts' &&
        key !== 'sourceImages' &&
        !SIGNED_URL.test(JSON.stringify(value))
    )
  );
  if (Object.keys(samples).length) training.samples = samples;
  const settings: TrainingSettingsExport = {
    workflowId: w.id,
    name,
    createdAt: w.createdAt,
    base,
    media,
    ...(typeof meta.loraType === 'string' ? { loraType: meta.loraType } : {}),
    ...(typeof meta.cardType === 'string' ? { cardType: meta.cardType } : {}),
    ...(typeof meta.versionKey === 'string' ? { versionKey: meta.versionKey } : {}),
    ...(sourceWorkflowId ? { sourceWorkflowId } : {}),
    ...(sourceEpoch !== undefined ? { sourceEpoch } : {}),
    imageCount:
      trainedCount ||
      (typeof meta.imageCount === 'number' ? meta.imageCount : 0) ||
      (typeof input.trainingDataImagesCount === 'number' ? input.trainingDataImagesCount : 0),
    samplePrompts: prompts,
    ...(input.samples?.negativePrompt ? { negativePrompt: input.samples.negativePrompt } : {}),
    training,
  };

  return {
    workflowId: w.id,
    name,
    base,
    code,
    state,
    waiting,
    createdAt: w.createdAt,
    ...(state === 'review' && {
      heldSince: trainingHeldSince(startedAt, w.createdAt) ?? undefined,
    }),
    startedAt,
    completedAt,
    ecosystem: typeof input.ecosystem === 'string' && input.ecosystem ? input.ecosystem : undefined,
    engine: typeof input.engine === 'string' && input.engine ? input.engine : undefined,
    media,
    isVideo: media === 'video',
    prompts,
    ...(input.samples?.sourceImages?.length ? { sourceImages: input.samples.sourceImages } : {}),
    plannedEpochs: input.epochs ?? undefined,
    progress,
    ...(queue && { queue }),
    liveTraceUrl,
    traces,
    epochs,
    dataset,
    sourceWorkflowId,
    sourceEpoch,
    modelId: typeof meta.modelId === 'number' ? meta.modelId : undefined,
    modelVersionId: typeof meta.modelVersionId === 'number' ? meta.modelVersionId : undefined,
    settings,
  };
}

const blobExt = (id: string, fallback: string): string => {
  const dot = id.lastIndexOf('.');
  return dot > 0 ? id.slice(dot) : fallback;
};

/** The orchestrator rejects a blobArchive step with more entries than this. */
export const MAX_ARCHIVE_ENTRIES = 1000;

/** Filename stem shared by every file a run downloads: `<run>-<base>`, so a folder of LoRAs sorts by
 *  run and still says what each was trained on. The base is dropped when unknown or already in the
 *  run name (`style-flux` on Flux would otherwise read `style-flux-flux`). */
export function runFileStem(name: string, base: string): string {
  const run = slugify(name, 'training');
  const baseSlug = base === UNKNOWN_BASE ? '' : slugify(base);
  return baseSlug && !run.includes(baseSlug) ? `${run}-${baseSlug}` : run;
}

/** Zero-padded to the run's largest epoch number (min 2 digits) so names sort in epoch order. */
export function epochTag(epoch: number, maxEpoch: number): string {
  return String(epoch).padStart(Math.max(2, String(maxEpoch).length), '0');
}

/** One epoch's weights file name, in the archive and as a single download alike. */
export function epochWeightsFileName(
  stem: string,
  epoch: number,
  maxEpoch: number,
  blobKey?: string
): string {
  return `${stem}-epoch-${epochTag(epoch, maxEpoch)}${blobExt(blobKey ?? '', '.safetensors')}`;
}

/** A signed epoch-weights URL that downloads as `fileName` instead of the opaque blob id. The
 *  orchestrator's signature covers only the path, so the added `filename`/`download` params pass
 *  through to its Content-Disposition; an orchestrator that ignores them still serves the file. */
export function namedDownloadUrl(url: string, fileName: string): string {
  try {
    new URL(url);
  } catch {
    return url;
  }
  // Appended, not rebuilt through URLSearchParams, so the signed query keeps its exact encoding.
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}filename=${encodeURIComponent(fileName)}&download=true`;
}

export type ArchiveKind = 'weights' | 'samples';
export interface ArchivePart {
  entries: { blobId: string; fileName: string }[];
  archiveName: string;
}

/** The orchestrator's archive URL carries the whole manifest in its path (base64 JSON of every blob id
 *  and entry name, plus a signature), and a request line past ~8 KB is refused with 414. A run's
 *  archive is split into parts whose estimated token stays under this. */
export const ARCHIVE_TOKEN_BUDGET = 6000;

/** Upper estimate of the archive token's length: the orchestrator's manifest JSON (`e`: entries as
 *  `id`/`n`, `a`: archive name, `f`: format, `x`: expiry), base64-encoded, plus its signature. Non-ASCII
 *  and HTML-sensitive characters are counted as the `\uXXXX` escape its serializer writes. */
export function estimateArchiveTokenLength(part: ArchivePart): number {
  const manifest = JSON.stringify({
    e: part.entries.map((e) => ({ id: e.blobId, n: e.fileName })),
    a: part.archiveName,
    f: 0,
    x: '2026-01-01T00:00:00.0000000Z',
  }).replace(/[^\x20-\x7e]|[+&<>'`]/g, '\\u0000');
  return Math.ceil(manifest.length / 3) * 4 + 64;
}

/** A run's "download all" archives of one kind — `weights` (every epoch's LoRA) or `samples` (every
 *  epoch's sample images) — ascending by epoch, deduped by blob id, packed into as few parts as
 *  `ARCHIVE_TOKEN_BUDGET` and `MAX_ARCHIVE_ENTRIES` allow. Weights and samples are separate archives
 *  so the file a user can't regenerate never shares a URL budget with dozens of images. Legacy runs
 *  whose epochs carry only signed URLs (no blob ids) yield no parts. */
export function epochArchiveParts(w: FetchedWorkflow, kind: ArchiveKind): ArchivePart[] {
  const { output, name, base } = resolveWorkflow(w);
  // Flat names (`<run>-<base>-epoch-03.safetensors`, `…-epoch-03-sample-2.png`): the orchestrator
  // strips path components from entry names.
  const stem = runFileStem(name, base);
  const epochs = [...(output.epochs ?? [])].sort(
    (a, b) => (a.epochNumber ?? 0) - (b.epochNumber ?? 0)
  );
  const maxEpoch = epochs.at(-1)?.epochNumber ?? 0;
  const tag = (e: TrainingEpochOutput) => epochTag(e.epochNumber ?? 0, maxEpoch);

  const entries: ArchivePart['entries'] = [];
  const seen = new Set<string>();
  const add = (blobId: string, fileName: string) => {
    if (seen.has(blobId)) return;
    seen.add(blobId);
    entries.push({ blobId, fileName });
  };
  for (const e of epochs) {
    if (kind === 'weights') {
      const key = epochModelKey(e.model);
      if (key) add(key, epochWeightsFileName(stem, e.epochNumber ?? 0, maxEpoch, key));
    } else {
      epochSamples(e).forEach((sample, i) => {
        if (!sample.available || typeof sample.id !== 'string' || !sample.id) return;
        add(sample.id, `${stem}-epoch-${tag(e)}-sample-${i + 1}${blobExt(sample.id, '')}`);
      });
    }
  }

  const label = kind === 'weights' ? 'checkpoints' : 'samples';
  // Packed against the longest name a part can get, so renaming parts afterwards can't push one over.
  const nameFor = (i: number, total: number) =>
    total === 1 ? `${stem}-${label}.zip` : `${stem}-${label}-${i + 1}-of-${total}.zip`;
  const worstName = nameFor(998, 999);
  const groups: ArchivePart['entries'][] = [];
  let current: ArchivePart['entries'] = [];
  for (const entry of entries) {
    const next = [...current, entry];
    const fits =
      next.length <= MAX_ARCHIVE_ENTRIES &&
      estimateArchiveTokenLength({ entries: next, archiveName: worstName }) <= ARCHIVE_TOKEN_BUDGET;
    if (fits || current.length === 0) current = next;
    else {
      groups.push(current);
      current = [entry];
    }
  }
  if (current.length) groups.push(current);
  return groups.map((g, i) => ({ entries: g, archiveName: nameFor(i, groups.length) }));
}

/** One sample image for the client-built samples zip: `base` names the image and its `.txt` (the
 *  prompt that made it), as the dataset zip pairs an image with its caption. */
export interface SampleZipEntry {
  base: string;
  ext?: string;
  caption: string;
  url: string;
}

/** Every epoch's samples, ascending, as `<run>-<base>-epoch-NN-sample-K`: K is the prompt slot, kept
 *  when a slot's sample is missing so a name always means the same prompt across epochs. Built from
 *  the signed URLs, not blob ids, so a legacy run's samples download too. */
export function sampleZipEntries(
  d: Pick<TrainingDetail, 'name' | 'base' | 'prompts' | 'epochs'>
): SampleZipEntry[] {
  const stem = runFileStem(d.name, d.base);
  const epochs = [...d.epochs].sort((a, b) => a.number - b.number);
  const maxEpoch = Math.max(0, ...epochs.map((e) => e.number));
  return epochs.flatMap((e) =>
    e.samples.flatMap((url, i) =>
      url
        ? [
            {
              base: `${stem}-epoch-${epochTag(e.number, maxEpoch)}-sample-${i + 1}`,
              ext: extOfAir(url),
              caption: d.prompts[i] ?? '',
              url,
            },
          ]
        : []
    )
  );
}

/** Preview rows for the dev-login user (id 0), who has no real orchestrator token. */
export const SAMPLE_ROWS: TrainingRow[] = [
  {
    name: 'my_character',
    base: 'Flux · Dev',
    baseFamily: 'Flux',
    code: 'FL',
    state: 'ready',
    sub: `${mediaCount(12, 'image')} · character`,
    progressPct: 0,
    progress: '',
    sampleUrls: [],
    media: 'image',
    isVideo: false,
    hasModel: false,
  },
  {
    name: 'ink_wash_style',
    base: 'SDXL · Standard',
    baseFamily: 'SDXL',
    code: 'XL',
    state: 'training',
    sub: `${mediaCount(28, 'image')} · style`,
    progressPct: 62,
    progress: 'step 5,120 / 8,400 · checkpoint 6/10',
    sampleUrls: [],
    media: 'image',
    isVideo: false,
    hasModel: false,
  },
  {
    name: 'watercolor_portraits',
    base: 'Flux · Dev',
    baseFamily: 'Flux',
    code: 'FL',
    state: 'training',
    sub: `${mediaCount(20, 'image')} · style`,
    progressPct: 0,
    progress: 'waiting for a trainer',
    waiting: 'queued',
    sampleUrls: [],
    media: 'image',
    isVideo: false,
    hasModel: false,
  },
  {
    name: 'chibi_pack',
    base: 'SDXL · Pony',
    baseFamily: 'SDXL',
    code: 'XL',
    state: 'published',
    sub: `${mediaCount(40, 'image')} · 1.2k downloads`,
    progressPct: 0,
    progress: '',
    sampleUrls: [],
    media: 'image',
    isVideo: false,
    hasModel: true,
  },
  {
    name: 'retro_poster',
    base: 'SDXL · Illustrious',
    baseFamily: 'SDXL',
    code: 'XL',
    state: 'failed',
    sub: 'refunded ⚡ 1,750',
    progressPct: 0,
    progress: '',
    sampleUrls: [],
    media: 'image',
    isVideo: false,
    hasModel: false,
  },
];

/** A finished-run detail for the dev-login preview (which has no real token to fetch one). */
export const SAMPLE_DETAIL: TrainingDetail = {
  workflowId: 'preview',
  name: 'my_character',
  base: 'SDXL · Standard',
  code: 'XL',
  state: 'ready',
  createdAt: '2026-08-21T16:48:19.000Z',
  startedAt: '2026-08-21T16:50:02.000Z',
  completedAt: '2026-08-21T17:34:40.000Z',
  ecosystem: 'sdxl',
  media: 'image',
  isVideo: false,
  prompts: [
    '1girl, solo, blue eyes, long silver hair, standing in a sunlit forest, detailed background',
    '1girl, close-up portrait, soft studio lighting, neutral expression, freckles',
    '1girl, full body, dynamic pose, city street at night, neon reflections',
  ],
  // The standard 3 samples per epoch, index-aligned to the prompts above. Epoch 8 drops its middle image
  // to exercise the missing-slot path.
  epochs: [4, 6, 8, 10].map((n, idx) => ({
    id: `${n}-${idx}`,
    number: n,
    samples: [0, 1, 2].map((i) =>
      n === 8 && i === 1 ? null : `https://picsum.photos/seed/ts-${n}-${i}/400`
    ),
    modelUrl: '#',
    modelKey: `preview-epoch-${n}`,
    sizeBytes: 36_000_000 + n * 1024,
  })),
  traces: [],
  // Preview dataset: picsum stand-ins keyed to bogus airs (the proxy is never hit in dev preview).
  dataset: [0, 1, 2, 3, 4, 5].map((i) => ({
    air: `https://picsum.photos/seed/ts-ds-${i}/300`,
    caption: `1girl, sample tag ${i + 1}, studio lighting`,
  })),
  settings: {
    workflowId: 'preview',
    name: 'my_character',
    createdAt: '2026-08-21T16:48:19.000Z',
    base: 'SDXL · Standard',
    media: 'image',
    loraType: 'character',
    cardType: 'sdxl',
    versionKey: 'sdxl',
    imageCount: 6,
    samplePrompts: [],
    training: {
      engine: 'ai-toolkit',
      ecosystem: 'sdxl',
      steps: 2000,
      epochs: 10,
      batchSize: 4,
      lr: 5e-4,
      textEncoderLr: 5e-5,
      trainTextEncoder: true,
      lrScheduler: 'cosine',
      optimizerType: 'adafactor',
      networkDim: 32,
      networkAlpha: 32,
      resolution: 1024,
      triggerWord: 'my_character',
    },
  },
};
