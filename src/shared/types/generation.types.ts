import type { ModelVersionTerms } from '@civitai/buzz';
import type { SamplingMode } from '@civitai/shared/basemodel2/model';
import type { Range } from '~/shared/constants/basemodel.constants';
import type { Availability, MediaType, ModelType } from '~/shared/utils/prisma/enums';

export type ResourceSettings = {
  strength: Range;
  clipSkip?: number;
};

/** Advisory bands inside the generator's own range, which the user may leave. */
export type RecommendedSettings = { steps?: Range; cfgScale?: Range };

type NodeRef = [string, number];
export type ComfyNode = {
  inputs: Record<string, number | string | NodeRef>;
  class_type: string;
  _meta?: Record<string, string>;
  _children?: { node: ComfyNode; inputKey: string }[];
};

export type GenerationFileChoice = {
  id: number;
  /** `getFileLabel`'s precision/quant label; absent when the file states none. */
  label?: string;
  /** The file name, which tells apart two files with the same label. */
  name: string;
  sizeKB: number;
  isDefault: boolean;
};

export type GenerationResourceBase = {
  id: number;
  name: string;
  trainedWords: string[];
  baseModel: string;
  paidAccess?: { endsAt: Date | null; terms: ModelVersionTerms } | null;
  canGenerate: boolean;
  hasAccess: boolean;
  air?: string;
  /**
   * The ModelFile the user picked for the generator to load; absent means the version's default.
   * On a stored run it is the file that run loaded.
   */
  fileId?: number;
  /** Files the user may pick between (`getGenerationFileChoices`); absent unless there are two or more. */
  fileChoices?: GenerationFileChoice[];
  /** The entry of `fileChoices` the generator loads (the pick, else the default): what the UI names it by. */
  file?: GenerationFileChoice;
  additionalResourceCost?: boolean;
  availability?: Availability;
  epochNumber?: number;
  settings: ResourceSettings;
  /** A sampling mode LoRA's mode; its own band, where it has one, is in `recommendedSettings`. */
  samplingMode?: SamplingMode;
  /** A turbo sampling mode, as the release before sampling modes reads it (`withLegacyTurbo`). */
  turbo?: true;
  recommendedSettings?: RecommendedSettings;
  /** Whether the current user owns the model this resource belongs to (computed by server) */
  isOwnedByUser?: boolean;
  /** Private or not Published (`isRestrictedGenerationResource`, computed by server) */
  isPrivate?: boolean;
  /** Whether this resource's owner can receive a creator-tip share (computed by server) */
  tipsEnabled?: boolean;
  partnerService?: boolean;
  partnerTrains?: boolean;
  /**
   * Stamped by `getResourceData` for `Wildcards`-type ModelVersions. The
   * resolved `WildcardSet.id` corresponding to this ModelVersion — present
   * only when `model.type === 'Wildcards'` and the provisioning service has
   * a set for it. Downstream callers (form hydration, orchestrator) use
   * this as the signal to partition the entry out of `resources[]` and
   * into `snippets.wildcardSetIds`. See docs/features/prompt-snippets-v1.md
   * §"Wildcards models vs generation resources".
   */
  wildcardSetId?: number;
  /**
   * Target version id from this version's `meta.generationAlias`, surfaced by
   * `getResourceData`. When present, this resource is a "cover" that should be
   * swapped for the target version before generation (e.g. image remix). See
   * `swapGenerationAliases`.
   */
  aliasId?: number | null;
};

/** A resource as the form holds it and the request carries it: the data plus the chosen weight. */
export type GenerationResourceValue = GenerationResource & { strength: number };

export type GenerationResource = GenerationResourceBase & {
  model: {
    id: number;
    name: string;
    type: ModelType;
    nsfw?: boolean;
    poi?: boolean;
    minor?: boolean;
    sfwOnly?: boolean;
    userId?: number;
  };
  epochDetails?: {
    jobId: string;
    fileName: string;
    epochNumber: number;
    isExpired: boolean;
  };
  substitute?: GenerationResourceBase & { strength?: number };
  image?: {
    id: number;
    url: string;
    width: number;
    height: number;
    hash: string;
    type: MediaType;
    nsfwLevel: number;
  };
};
