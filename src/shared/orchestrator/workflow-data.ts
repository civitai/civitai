import type { NsfwLevel, WorkflowCost } from '@civitai/orchestration-client';
import { normalizeSelection, surfaceOfParams } from '~/shared/form-graph/generation/base-model';
import { isGlbFormat } from '~/shared/orchestrator/model3d-output';
import { outputDimensionsFromParams } from '~/shared/orchestrator/output-dimensions';
import type {
  NormalizedWorkflow,
  NormalizedWorkflowMetadata,
  NormalizedStep,
  NormalizedWorkflowStepOutput,
  NormalizedImageOutput,
  NormalizedVideoOutput,
  NormalizedAudioOutput,
  NormalizedModel3DAsset,
  NormalizedModel3DFile,
  NormalizedModel3DOutput,
} from '~/server/services/orchestrator/orchestration-new.service';
import type { ColorDomain } from '~/shared/constants/domain.constants';
import { UNMARKED_SOURCE_IMAGE_MESSAGE } from '~/shared/constants/mature-source.constants';
import {
  exceedsNsfwLevel,
  isPrivateMature,
  isMature,
} from '~/shared/constants/orchestrator.constants';
import { canUseWorkflowOutput } from '~/shared/generation/config/output-uses';
import { workflowConfigByKey } from '~/shared/generation/config/workflows';
import type { OutputUse } from '~/shared/generation/config/types';
import {
  orchestratorCompletedStatuses,
  orchestratorRefundableStatuses,
} from '~/shared/constants/generation.constants';

// =============================================================================
// Defaults
// =============================================================================
export const defaultWorkflowCost: WorkflowCost = {
  base: 0,
  total: 0,
  factors: { quantity: 1, size: 1, steps: 1, scheduler: 1, popularity: 1 },
  fixed: { additionalNetworks: 0, priority: 0, format: 0 },
  tips: { creators: 0, civitai: 0 },
};

/** Only a usable ratio: a size like "auto" or a negative one gives none (a square tile, as before). */
function aspectOf(params: Record<string, unknown>, index: number): number | undefined {
  const dims = outputDimensionsFromParams(params, { index });
  if (!dims) return undefined;
  const aspect = dims.width / dims.height;
  return Number.isFinite(aspect) && aspect > 0 ? aspect : undefined;
}

// =============================================================================
// WorkflowDataOptions
// =============================================================================
export interface WorkflowDataOptions {
  domain: Record<ColorDomain, boolean>;
  holdUnrated?: boolean;
}

export const PENDING_RATING = 'pendingRating';
export const NSFW_CAPPED = 'nsfwCapped';
export const NSFW_CAPPED_MESSAGE =
  "This generation is limited to a lower rating, so its mature result can't be shown.";
export const PRIVATE_GEN = 'privateGen';
export const PRIVATE_GEN_MESSAGE =
  "Private and unpublished models can only generate PG and PG-13 content, so this mature result can't be shown.";
const RESOURCE_MATURE_REFUSAL =
  'One or more resources used in this generation cannot be used to generate mature content.';
const MINOR_CONTENT = 'Inappropriate minor content detected.';

/**
 * Every output `blockedReason` a surface explains, from the orchestrator or `BlobData`. A
 * `capped` reason is a rating cap the yellow unlock never lifts, so it offers no unlock.
 */
const BLOCKED_REASONS: Record<string, { message: string; capped?: true }> = {
  ChildReference: { message: 'An inappropriate child reference was detected.' },
  Bestiality: { message: 'Bestiality detected.' },
  'Child Sexual - Anime': { message: MINOR_CONTENT },
  'Child Sexual - Realistic': { message: MINOR_CONTENT },
  NsfwLevel: { message: RESOURCE_MATURE_REFUSAL },
  NSFWLevel: { message: RESOURCE_MATURE_REFUSAL },
  NSFWLevelSourceImageRestricted: { message: UNMARKED_SOURCE_IMAGE_MESSAGE },
  [NSFW_CAPPED]: { message: NSFW_CAPPED_MESSAGE, capped: true },
  [PRIVATE_GEN]: { message: PRIVATE_GEN_MESSAGE, capped: true },
  siteRestricted: {
    message:
      'This result was rated mature and is not available on this site. Open it on civitai.red to use it.',
  },
  MatureContent: { message: 'This result was withheld as mature content.' },
  canUpgrade: { message: 'This result was rated mature. Unlock it with yellow Buzz to see it.' },
  membershipRequired: { message: 'This result requires a membership upgrade to view.' },
};

export const isCappedBlock = (blockedReason: string | null | undefined) =>
  !!blockedReason && !!BLOCKED_REASONS[blockedReason]?.capped;

export const blockedReasonMessage = (blockedReason: string | undefined) =>
  (blockedReason && BLOCKED_REASONS[blockedReason]?.message) ||
  `Generation blocked: ${blockedReason}.`;

/**
 * Video engines the orchestrator never rates (the provider moderates its own output), so a hold
 * on them never releases. Remove once it writes `nsfwLevel: 'na'` on unscanned outputs.
 */
const NEVER_RATED_VIDEO_SURFACES = new Set(['GeminiOmni', 'Grok', 'Kling', 'Veo3', 'Vidu']);

type StepParamsSource = {
  $type?: string;
  metadata?: Pick<NormalizedStep['metadata'], 'params' | 'partialParams'> | null;
};

type SuppressibleStep = {
  status?: NormalizedStep['status'];
  output: readonly unknown[];
  metadata?: Pick<NormalizedStep['metadata'], 'suppressOutput'> | null;
};

/** `StepData.suppressOutput` over raw or wrapped steps, so the patch path agrees with the queue. */
export function isStepOutputSuppressed(steps: readonly SuppressibleStep[], index: number) {
  const step = steps[index];
  if (step?.metadata?.suppressOutput !== true) return false;
  if (step.status !== 'succeeded' || step.output.length === 0) return true;
  return !steps
    .slice(index + 1)
    .some((s) => s.status && orchestratorRefundableStatuses.includes(s.status));
}

/**
 * A step's effective form params. The server flags whether `step.metadata.params` is a partial
 * DELTA vs a complete snapshot, so this never has to *decide* — it just applies the directive:
 *
 * - `partialParams` set (wildcard/snippet variant): `params` is a small overlay (e.g. the
 *   substituted prompt). Spread it over the workflow-level form snapshot to reconstruct the
 *   variant's effective params. The server sends only the delta — we complete it here, which
 *   keeps the API payload small (no full params duplicated per variant).
 * - otherwise: either/or. A complete snapshot (enhancement steps store the *source*
 *   generation here) is used verbatim; an absent one falls back to workflow params. We must
 *   NOT spread in this case, or the enhancement form's fields (`images`, `upscaler`, the
 *   `img2img:*` workflow key) would leak into a remix of the original.
 *
 * See docs/generation-metadata-architecture.md.
 */
export function resolveStepParams(
  stepMetadata: StepParamsSource['metadata'],
  wfParams: NormalizedWorkflowMetadata['params'] | null | undefined
): Partial<NormalizedWorkflowMetadata['params']> {
  const stepParams = stepMetadata?.params;
  if (stepMetadata?.partialParams && stepParams && Object.keys(stepParams).length > 0) {
    return { ...wfParams, ...stepParams };
  }
  if (stepParams && Object.keys(stepParams).length > 0) return stepParams;
  return wfParams ?? {};
}

/**
 * Whether a step is one of those engines generating video. An upscale or interpolation step
 * carries its source's base model in its params, but the orchestrator scans what it produces.
 */
export function isNeverRatedVideoStep(
  step: StepParamsSource,
  wfParams: NormalizedWorkflowMetadata['params'] | null | undefined
) {
  if (step.$type !== 'videoGen') return false;
  // Params record a base model, or an older release's ecosystem key.
  const surface = surfaceOfParams(resolveStepParams(step.metadata, wfParams));
  return !!surface && NEVER_RATED_VIDEO_SURFACES.has(surface);
}

/**
 * An output reported available before it is rated. Audio is never rated. A GLB mesh takes its
 * rating from its preview render; a non-GLB mesh (Tripo quad FBX) has no preview render, so it
 * counts as unrated until its auto-thumbnail's rating reaches it.
 */
export function isUnratedOutput(
  output: Pick<
    NormalizedWorkflowStepOutput,
    'type' | 'available' | 'nsfwLevel' | 'blockedReason'
  > & {
    format?: string;
  },
  neverRatedVideoStep = false
) {
  if (output.type === 'model3d' && isGlbFormat(output.format)) return false;
  if (output.type === 'audio') return false;
  if (output.type === 'video' && neverRatedVideoStep) return false;
  if (!output.available || output.nsfwLevel != null) return false;
  return !output.blockedReason || output.blockedReason === 'none';
}

type BlobOptions = WorkflowDataOptions & {
  allowMatureContent?: boolean | null;
  nsfwCap?: NsfwLevel | null;
};

// =============================================================================
// WorkflowData
// =============================================================================

/**
 * Workflow-level data accessor. Extends NormalizedWorkflow with resolved
 * metadata getters (params, resources, remixOfId).
 *
 * Handles the full initialization chain:
 * - Wraps raw steps in StepData (metadata fallback)
 * - Wraps raw outputs in BlobData subclasses (NSFW blocking)
 * - Wires parent references (StepData.workflow, BlobData.step)
 */
export interface WorkflowData extends NormalizedWorkflow {
  steps: StepData[];
}
export class WorkflowData {
  constructor(
    workflow: Record<string, any> & { metadata?: NormalizedWorkflowMetadata },
    options: WorkflowDataOptions
  ) {
    Object.assign(this, workflow);

    // Initialize chain: StepData → BlobData with parent refs
    const blobOptions: BlobOptions = {
      allowMatureContent: this.allowMatureContent,
      nsfwCap: this.nsfwCap,
      ...options,
    };
    this.steps = (this.steps ?? []).map((rawStep: any) => {
      if (rawStep instanceof StepData) {
        rawStep._setWorkflow(this);
        return rawStep;
      }

      return new StepData(rawStep, this, blobOptions);
    });
  }

  get params() {
    return this.metadata?.params ?? {};
  }
  get resources() {
    return this.metadata?.resources ?? [];
  }
  get remixOfId() {
    return this.metadata?.remixOfId;
  }

  /** The step carrying the source generation an enhancement workflow was run on, if any. */
  get sourceLineageStep(): StepData | undefined {
    return this.steps.find((step) => step.metadata?.sourceLineage === true);
  }

  /** All succeeded, non-blocked, non-hidden outputs across all steps. */
  get succeededOutput() {
    return this.steps.flatMap((s) => s.succeededOutput);
  }
  /** All displayable outputs across all steps (includes upgradeable). */
  get displayOutput() {
    return this.steps.flatMap((s) => s.displayOutput);
  }
  get pendingRatingOutput() {
    return this.steps.flatMap((s) => s.pendingRatingOutput);
  }

  /** Steps whose outputs the user is shown (not suppressOutput). */
  get #shownSteps() {
    return this.steps.filter((s) => !s.suppressOutput);
  }
  /** Includes outputs that have not landed yet. */
  get shownOutput() {
    return this.#shownSteps.flatMap((s) => s.output);
  }
  get outputCount() {
    return this.shownOutput.length;
  }
  /**
   * How many outputs the user should end up with: the shown outputs once the orchestrator has
   * listed any, else the quantity the request asked for. Under-counts when only some of several
   * shown steps have listed their outputs yet.
   */
  get expectedOutputCount(): number {
    return this.outputCount || ((this.params.quantity as number | undefined) ?? 1);
  }
  /**
   * The aspect ratio (width / height) the request's params give output `index`, by the rule that
   * sizes listed outputs (`outputDimensionsFromParams`); undefined when they give none.
   */
  expectedOutputAspectAt(index: number): number | undefined {
    return aspectOf(this.params as Record<string, unknown>, index);
  }
  get completedCount() {
    return this.#shownSteps.reduce((n, s) => n + s.completedCount, 0);
  }
  get processingCount() {
    return this.awaitingOutputs.length;
  }
  /** Shown outputs still waiting on a result. See `StepData.awaitingOutputs`. */
  get awaitingOutputs(): Array<ImageBlob | VideoBlob | AudioBlob | Model3DBlob> {
    return this.#shownSteps.flatMap((s) => s.awaitingOutputs);
  }
  get blockedCount() {
    return this.#shownSteps.reduce((n, s) => n + s.blockedCount, 0);
  }
  get blockedReasons(): string[] {
    return this.#shownSteps.flatMap((s) => s.blockedReasons);
  }

  /** Whether any step still owes the user an output. See `StepData.awaitingOutput`. */
  get awaitingOutput(): boolean {
    if (!this.steps.length) return true;
    return this.steps.some((s) => s.awaitingOutput);
  }

  /** Create a StepData bound to this workflow. */
  step(step: Record<string, any> & Pick<NormalizedStep, 'metadata'>) {
    return new StepData(step, this);
  }
}

// =============================================================================
// StepData
// =============================================================================

/**
 * Step-level data accessor. Extends NormalizedStep with resolved metadata
 * getters that fall back to workflow metadata when step metadata is empty.
 */
export interface StepData extends NormalizedStep {
  output: Array<ImageBlob | VideoBlob | AudioBlob | Model3DBlob>;
}
export class StepData {
  #workflow: WorkflowData;

  constructor(
    step: Record<string, any> & Pick<NormalizedStep, 'metadata'>,
    workflow: WorkflowData,
    blobOptions?: BlobOptions
  ) {
    Object.assign(this, step);
    this.#workflow = workflow;

    // Wrap raw outputs in the appropriate BlobData subclass when options are provided.
    // BlobData is abstract, so any instanceof BlobData is one of the concrete subclasses.
    if (blobOptions) {
      this.output = (this.output ?? ([] as any[])).map((item: any, index: number) =>
        item instanceof BlobData
          ? (item as ImageBlob | VideoBlob | AudioBlob | Model3DBlob)
          : BlobData.from(item, { step: this, index, ...blobOptions })
      );
    }
  }

  /** @internal Re-parent onto a different WorkflowData (used when rebuilding WorkflowData from existing StepData instances). */
  _setWorkflow(workflow: WorkflowData) {
    this.#workflow = workflow;
  }

  get workflow(): WorkflowData {
    return this.#workflow;
  }

  get params(): Partial<NormalizedWorkflowMetadata['params']> {
    return resolveStepParams(this.metadata, this.#workflow.metadata?.params);
  }
  /**
   * See `WorkflowData.expectedOutputAspectAt`. Sized from the step's params over the workflow's,
   * field by field, as the server's `formatStepOutputs` callers build `paramsForDimensions`
   * (`{ ...wfParams, ...stepParams }`, for every step, partial or not), so a step whose own params
   * lack a size takes the workflow's.
   */
  expectedOutputAspectAt(index: number): number | undefined {
    return aspectOf({ ...this.#workflow.params, ...this.params } as Record<string, unknown>, index);
  }
  get resources(): NormalizedWorkflowMetadata['resources'] {
    if (this.metadata.resources?.length) return this.metadata.resources;
    return this.#workflow.metadata?.resources ?? [];
  }
  get remixOfId() {
    return this.metadata.remixOfId ?? this.#workflow.metadata?.remixOfId;
  }
  get prompt() {
    return (this.params as Record<string, unknown>)?.prompt as string | undefined;
  }

  /**
   * Whether this step's output should be hidden from the user: an intermediate step (a ControlNet
   * preprocess, Wan 2.2's 12fps pass) — unless a later step failed, in which case the intermediate
   * result is all the user got for what they were charged, so it is shown.
   */
  get suppressOutput(): boolean {
    if ((this.metadata as any)?.suppressOutput !== true) return false;
    const steps = this.#workflow.steps ?? [];
    const index = steps.indexOf(this);
    if (index < 0) return true;
    return isStepOutputSuppressed(steps, index);
  }

  /**
   * Logical media type of this step's output, independent of the blob container format.
   * An audio step emits an AudioBlob, or a VideoBlob when a cover image is bundled in — both
   * are semantically 'audio'.
   */
  get mediaType(): 'image' | 'video' | 'audio' {
    switch (this.$type) {
      case 'videoGen':
      case 'videoUpscaler':
      case 'videoEnhancement':
      case 'videoInterpolation':
      // preprocessVideo emits a VideoBlob.
      case 'preprocessVideo':
        return 'video';
      case 'aceStepAudio':
      case 'miniMaxMusic3':
      case 'yuE2':
      case 'soniloAudioGen':
      case 'seedAudioGen':
        return 'audio';
      default:
        return 'image';
    }
  }

  /** Outputs that have landed, not blocked, and not hidden. */
  get succeededOutput(): Array<ImageBlob | VideoBlob | AudioBlob | Model3DBlob> {
    if (this.suppressOutput) return [];
    return this.output.filter((x) => x.available && !x.blockedReason && !x.hidden);
  }
  /** Outputs suitable for display — not hidden, not hard-blocked (upgradeable + errored items included). */
  get displayOutput(): Array<ImageBlob | VideoBlob | AudioBlob | Model3DBlob> {
    if (this.suppressOutput) return [];
    return this.output.filter((x) => x.displayable);
  }
  get pendingRatingOutput(): Array<ImageBlob | VideoBlob | AudioBlob | Model3DBlob> {
    if (this.suppressOutput) return [];
    return this.output.filter((x) => x.pendingRating && !x.hidden);
  }
  /** Count of outputs that have landed (available). */
  get completedCount(): number {
    return this.output.filter((x) => x.available).length;
  }
  /** Count of outputs still waiting on a result (step hasn't terminated, blob not yet available, not blocked). */
  get processingCount(): number {
    return this.awaitingOutputs.length;
  }
  /**
   * Outputs the orchestrator has listed that are still waiting on a result: the step hasn't
   * terminated, the blob isn't available yet, and it isn't blocked.
   */
  get awaitingOutputs(): Array<ImageBlob | VideoBlob | AudioBlob | Model3DBlob> {
    if (this.status && orchestratorCompletedStatuses.includes(this.status)) return [];
    return this.output.filter((x) => !x.available && !x.blockedReason);
  }
  /** Count of outputs with a blockedReason. */
  get blockedCount(): number {
    return this.blockedReasons.length;
  }
  /** Blocked reason strings (for display grouping), not counting those only waiting on a rating. */
  get blockedReasons(): string[] {
    return this.output
      .map((x) => x.blockedReason)
      .filter((x): x is string => !!x && x !== PENDING_RATING);
  }
  /**
   * Whether this step still owes the user an output. A non-terminal status is not
   * enough on its own: the orchestrator holds a workflow at `processing` indefinitely
   * when a mature result needs the owner to unlock it (`allowMatureContent: false` +
   * `upgradeMode: 'manual'`), and every output has already landed by then.
   */
  get awaitingOutput(): boolean {
    if (this.status && orchestratorCompletedStatuses.includes(this.status)) return false;
    return !this.output.length || this.processingCount > 0;
  }
}

// =============================================================================
// BlobData (abstract base)
// =============================================================================

type BlobConstructorArgs = {
  data: NormalizedWorkflowStepOutput;
  step: StepData;
  index: number;
} & BlobOptions;

/**
 * Abstract base for workflow output blobs. Concrete subclasses:
 * - ImageBlob   (type: 'image')
 * - VideoBlob   (type: 'video')
 * - AudioBlob   (type: 'audio')
 * - Model3DBlob (type: 'model3d')
 *
 * Subclasses carry no normalization logic — everything is pre-shaped by
 * `formatStepOutputs` before the raw payload reaches here. The base handles:
 * - Shared blob fields (id, url, available, blockedReason, nsfwLevel, ...)
 * - NSFW blocking / upgrade / private-gen rules
 * - Parent-step ref and resolved metadata accessors (params/resources/remixOfId)
 */
export abstract class BlobData {
  abstract readonly type: 'image' | 'video' | 'audio' | 'model3d';

  url!: string;
  seed?: number | null;
  id!: string;
  available!: boolean;
  urlExpiresAt?: string | null;
  nsfwLevel?: NsfwLevel;
  blockedReason?: string | null;

  #step: StepData;
  #index: number;

  constructor({
    data,
    allowMatureContent,
    nsfwCap,
    step,
    index,
    domain,
    holdUnrated,
  }: BlobConstructorArgs) {
    Object.assign(this, data);
    this.#step = step;
    this.#index = index;

    // Derive seed from step params base seed + output index
    const baseSeed = step.params?.seed as number | undefined;
    if (baseSeed != null) this.seed = baseSeed + index;

    // isPrivateGeneration lives on workflow.metadata (not per-step); fall back to
    // step.metadata for backward compatibility with older workflows that wrote it there.
    const isPrivateGeneration =
      (step.workflow?.metadata as any)?.isPrivateGeneration ??
      (step.metadata as any)?.isPrivateGeneration ??
      false;

    if (domain.green && this.blockedReason === 'MatureContent') {
      this.blockedReason = 'siteRestricted';
    }

    // Off green, an output withheld as 'MatureContent' (workflow created with mature content off,
    // e.g. on .com) goes through the rules below like any other, so a rated-mature one can offer its
    // owner the unlock; when no rule matches it keeps 'MatureContent'.
    const withheldMature = this.blockedReason === 'MatureContent';
    if (data.blockedReason === 'none' || withheldMature) this.blockedReason = null;

    if (!this.blockedReason) {
      // Stored as a blockedReason so every `!blockedReason` check downstream treats the output as
      // not yet shown.
      const neverRated = isNeverRatedVideoStep(step, step.workflow?.metadata?.params);
      if (holdUnrated && isUnratedOutput(data, neverRated)) {
        this.blockedReason = PENDING_RATING;
      } else if (isPrivateGeneration && isPrivateMature(data.nsfwLevel)) {
        // Ahead of the cap: a private submit always carries a PG-13 cap, and this names its cause.
        this.blockedReason = PRIVATE_GEN;
      } else if (nsfwCap && exceedsNsfwLevel(data.nsfwLevel, nsfwCap)) {
        // The orchestrator reports these available but serves a placeholder in their place.
        this.blockedReason = NSFW_CAPPED;
      } else if (isMature(data.nsfwLevel)) {
        if (domain.green) this.blockedReason = 'siteRestricted';
        else if (allowMatureContent === false) this.blockedReason = 'canUpgrade';
      }
      if (withheldMature && !this.blockedReason) this.blockedReason = 'MatureContent';
    }
  }

  /** Factory: instantiate the correct subclass based on `data.type`. */
  static from(
    data: NormalizedWorkflowStepOutput,
    opts: Omit<BlobConstructorArgs, 'data'>
  ): ImageBlob | VideoBlob | AudioBlob | Model3DBlob {
    const args = { data, ...opts } as BlobConstructorArgs;
    switch (data.type) {
      case 'image':
        return new ImageBlob(args as BlobConstructorArgs & { data: NormalizedImageOutput });
      case 'video':
        return new VideoBlob(args as BlobConstructorArgs & { data: NormalizedVideoOutput });
      case 'audio':
        return new AudioBlob(args as BlobConstructorArgs & { data: NormalizedAudioOutput });
      case 'model3d':
        return new Model3DBlob(args as BlobConstructorArgs & { data: NormalizedModel3DOutput });
      default: {
        const _exhaustive: never = data;
        void _exhaustive;
        throw new Error('Unknown blob type');
      }
    }
  }

  get canUpgrade() {
    return this.blockedReason === 'canUpgrade';
  }

  get pendingRating() {
    return this.blockedReason === PENDING_RATING;
  }

  /** The workflow that made this output: the generation's key, over a step's. */
  #workflowKey() {
    return this.#step.workflow.params.workflow ?? this.params.workflow;
  }

  /** Whether this output can be used for `use`, by the workflow that made it. */
  canUse(use: OutputUse) {
    return canUseWorkflowOutput(this.#workflowKey(), use);
  }

  /** Whether the workflow that made this output keeps its prompt and details hidden. */
  get hideDetails() {
    const key = this.#workflowKey();
    return typeof key === 'string' && !!workflowConfigByKey.get(key)?.hideDetails;
  }

  /** Whether this image's block can be resolved in-place (upgrade or redirect). */
  get hasResolvableBlock() {
    return (
      this.blockedReason === 'canUpgrade' ||
      this.blockedReason === 'siteRestricted' ||
      this.blockedReason === 'membershipRequired'
    );
  }

  /**
   * Whether the output failed to materialize. True when the parent step reached a
   * terminal state (`succeeded` / `failed` / `expired` / `canceled`) but the blob
   * itself never became `available` — indicates the worker finished without producing
   * a usable output (e.g. blob upload failed post-job).
   */
  get errored(): boolean {
    if (this.available) return false;
    const status = this.#step.status;
    return !!status && orchestratorCompletedStatuses.includes(status);
  }

  /** Whether this output should be shown in the UI (not hidden, not hard-blocked). */
  get displayable(): boolean {
    return !this.hidden && (!this.blockedReason || this.hasResolvableBlock);
  }

  /**
   * Per-output metadata from step (hidden, feedback, favorite, etc.).
   *
   * Merges the current `metadata.output` field with the legacy `metadata.images`
   * field (pre-rename workflows). The new-key value wins per-field for a given
   * blob id, so post-rename writes override legacy state cleanly while still
   * preserving any legacy fields that haven't been re-written.
   */
  get outputMeta():
    | {
        hidden?: boolean;
        feedback?: 'liked' | 'disliked';
        favorite?: boolean;
        comments?: string;
        postId?: number;
      }
    | undefined {
    const meta = this.#step.metadata as any;
    const legacy = meta?.images?.[this.id];
    const current = meta?.output?.[this.id];
    if (!legacy && !current) return undefined;
    return { ...legacy, ...current };
  }

  /** Whether the user has marked this output as hidden (deleted). */
  get hidden(): boolean {
    return this.outputMeta?.hidden ?? false;
  }

  /** Position of this output within the step's output array. */
  get index(): number {
    return this.#index;
  }

  /**
   * Logical media type, derived from the parent step's `$type`.
   * Distinct from `type` (the blob container format): an audio step's cover-image output is a
   * VideoBlob, but its mediaType is still 'audio'.
   */
  get mediaType(): 'image' | 'video' | 'audio' {
    return this.#step.mediaType;
  }

  /** Parent step. */
  get step(): StepData {
    return this.#step;
  }

  /** Parent workflow. */
  get workflow(): WorkflowData {
    return this.step.workflow;
  }

  /** Parent step name (derived from the parent StepData). */
  get stepName(): string {
    return this.#step.name;
  }

  /** Parent workflow id (derived from the parent WorkflowData). */
  get workflowId(): string {
    return this.workflow.id;
  }

  /** Resolved params from the parent step (step metadata → workflow metadata fallback). */
  get params(): Partial<NormalizedWorkflowMetadata['params']> {
    return this.step.params;
  }

  /** Resolved resources from the parent step (step metadata → workflow metadata fallback). */
  get resources(): NormalizedWorkflowMetadata['resources'] {
    return this.step.resources;
  }

  /** Remix reference from the parent step (step metadata → workflow metadata fallback). */
  get remixOfId() {
    return this.step.remixOfId;
  }

  /** The base model the params record, read from an older ecosystem key too. */
  get baseModel(): string | undefined {
    return normalizeSelection({ ...this.params }).baseModel as string | undefined;
  }
}

// =============================================================================
// Concrete blob subclasses
// =============================================================================

export class ImageBlob extends BlobData {
  readonly type = 'image' as const;
  // `declare` — these are populated by `BlobData`'s `Object.assign(this, data)`. Without it,
  // under `useDefineForClassFields` (SWC/Next default) the field declarations would re-run
  // after `super()` and reset the assigned values to `undefined`.
  declare width: number;
  declare height: number;
  declare aspect: number;
  declare previewUrl?: string | null;
  declare previewUrlExpiresAt?: string | null;
  constructor(args: BlobConstructorArgs & { data: NormalizedImageOutput }) {
    super(args);
  }
}

export class VideoBlob extends BlobData {
  readonly type = 'video' as const;
  // `declare` — see ImageBlob; assigned by the base, must not be re-initialized here.
  declare width: number;
  declare height: number;
  declare aspect: number;
  constructor(args: BlobConstructorArgs & { data: NormalizedVideoOutput }) {
    super(args);
  }
}

export class AudioBlob extends BlobData {
  readonly type = 'audio' as const;
  readonly aspect = 1;
  /** Audio has no intrinsic dimensions — these defaults size the card layout uniformly with image/video. */
  readonly width = 512;
  readonly height = 512;
  // `declare` — assigned by the base `Object.assign`; see ImageBlob.
  declare duration?: number | null;
  constructor(args: BlobConstructorArgs & { data: NormalizedAudioOutput }) {
    super(args);
  }
}

/**
 * 3D model output (PolyGen). `url` is the primary mesh (GLB); `variants`
 * carries alternate-format exports (FBX, etc.); `thumbnailUrl` is the 2D
 * preview shown on queue/grid cards. The 3D viewer itself only mounts on
 * detail pages — see Model3DCard / Model3DQueueCardOutputs.
 */
export class Model3DBlob extends BlobData {
  readonly type = 'model3d' as const;
  /** Square placeholder dims so the card sizes consistently with image/video. */
  readonly aspect = 1;
  readonly width = 512;
  readonly height = 512;
  // `declare` — see ImageBlob. These are populated by `BlobData`'s
  // `Object.assign(this, data)` in the base ctor. Without `declare`, under
  // `useDefineForClassFields` (SWC/Next default for modern targets) the
  // subclass field declarations re-fire after `super()` returns and reset
  // the values to `undefined` — which is exactly what was making the
  // QueueItem render "No preview available": format/variants/thumbnailUrl
  // were being nuked on every Model3DBlob construction.
  declare format: string;
  declare variants?: Array<{
    id: string;
    format: string;
    url: string;
    available: boolean;
    urlExpiresAt?: string | null;
  }>;
  declare thumbnailId?: string | null;
  declare thumbnailUrl?: string | null;
  declare thumbnailUrlExpiresAt?: string | null;
  declare thumbnailNsfwLevel?: NsfwLevel;
  // Sibling meshes from the PolyGen workflow. All `declare`-d for the
  // same Object.assign-survival reason as the rest of this class.
  declare rigged?: Model3DAsset;
  declare animated?: Model3DAsset;
  declare basicAnimations?: { walking?: Model3DAsset; running?: Model3DAsset };
  constructor(args: BlobConstructorArgs & { data: NormalizedModel3DOutput }) {
    super(args);
  }
}

/** Re-export of the asset shape used by Model3DBlob's sibling-mesh fields. */
export type Model3DFile = NormalizedModel3DFile;
export type Model3DAsset = NormalizedModel3DAsset;
