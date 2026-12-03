import type {
  AiToolkitTrainingInput,
  Fibo2AiToolkitTrainingInput,
  MingAiToolkitTrainingInput,
  MiniMaxH3ImageAiToolkitTrainingInput,
  Qwen21AiToolkitTrainingInput,
  YuE2AiToolkitTrainingInput,
} from '@civitai/orchestration-client';
import type JSZip from 'jszip';
import { type BaseModel } from '~/shared/constants/basemodel.constants';
import { getTrainingLicenseTerms } from '~/shared/constants/generation-license.constants';
import { OrchEngineTypes, OrchPriorityTypes } from '~/server/common/enums';
import type { FeatureFlagKey } from '~/server/services/feature-flags.service';
import { getMimeTypeFromExt, MEDIA_TYPE } from '~/shared/constants/mime-types';
import type {
  TrainingDetailsBaseModelList,
  TrainingDetailsParams,
} from '~/server/schema/model-version.schema';
import { getFileExtension } from '~/utils/string-helpers';
import { TrainingStatus } from '~/shared/utils/prisma/enums';
import { isDefined } from '~/utils/type-guards';
import { trainingStepDefault } from '@civitai/shared/training-step-default';

/** Training Studio gate (a `ModelCard.flagKey`, or its Kohya engine's) -> the feature flag that
 *  answers it in this app; the embedded element can't evaluate Flipt itself. A gate missing from
 *  this map is hidden in the embed for everyone. */
export const studioModelFlagFeatures = {
  'training-studio-kohya': 'trainingStudioKohya',
  'training-studio-tag-find-replace': 'trainingStudioTagFindReplace',
  'training-studio-elements-ui': 'trainingStudioElementsUi',
  'ming-training': 'mingTraining',
  'qwen21-training': 'qwen21Training',
  'fibo2-training': 'fibo2Training',
  'yue2-training': 'yue2Training',
  'flux3-klein-training': 'flux3KleinTraining',
  'moss-image-training': 'mossImageTraining',
  'flux2-klein-training': 'fluxTwoKleinTraining',
  'flux2-klein-edit-training': 'flux2KleinEditTraining',
  'training-studio-audio-training': 'trainingStudioAudioTraining',
  'krea2-training': 'krea2Training',
  'boogu-training': 'booguTraining',
  'mageflow-training': 'mageflowTraining',
  'ernie-training': 'ernieTraining',
  'hidream-o1-training': 'hidreamO1Training',
  'anima-training': 'animaTraining',
  'noobai-training': 'noobaiTraining',
  'minimaxh3-training': 'minimaxh3Training',
  'minimaxh3-image-training': 'minimaxh3ImageTraining',
  'zimage-turbo-training': 'zimageturboTraining',
  'ltx25-training': 'ltx25Training',
  'ltx23-training': 'ltx23Training',
} as const satisfies Record<string, FeatureFlagKey>;

export function enabledStudioModelFlags(
  features: Partial<Record<FeatureFlagKey, boolean>>
): string[] {
  return Object.entries(studioModelFlagFeatures)
    .filter(([, feature]) => features[feature])
    .map(([flagKey]) => flagKey);
}

/** Whether a user may generate with UNPUBLISHED training results (epoch checkpoints). The single
 *  definition behind the training-results Generate affordances and the Training Studio embed's
 *  `canGenerateUnpublished` host config — a change here must reach all of them at once. Ownership
 *  and the epoch window are enforced on the server. */
export function canGenerateWithEpochs(user: { id?: number } | null | undefined): boolean {
  return !!user?.id;
}

/** The Training Studio embed's `isPaidMember` host config. `undefined` = no session to read, which the
 *  element words as "unless you have a membership" rather than asserting either way. */
export function paidMemberHostFlag(
  user: { isPaidMember?: boolean } | null | undefined
): boolean | undefined {
  return user ? !!user.isPaidMember : undefined;
}

export const trainingBaseModelTypesImage = [
  'sd15',
  'sdxl',
  'sd35',
  'flux',
  'flux2',
  'flux2klein',
  'chroma',
  'qwen',
  'zimage',
  'ernie',
  'hidream-o1',
  'anima',
  'boogu',
  'krea2',
  'mageflow',
  'ideogram4',
  'ming',
  'qwen21',
  'mossimage',
  'flux3klein',
  'minimaxh3image',
  'fibo2',
] as const;
export const trainingBaseModelTypesVideo = [
  'hunyuan',
  'wan',
  'ltx2',
  'ltx23',
  'ltx25',
  'minimaxh3',
] as const;
export const trainingBaseModelTypesAudio = ['acestep15', 'acestep15xl', 'yue2'] as const;
export const trainingBaseModelType = [
  ...trainingBaseModelTypesImage,
  ...trainingBaseModelTypesVideo,
  ...trainingBaseModelTypesAudio,
] as const;
export type TrainingBaseModelType = (typeof trainingBaseModelType)[number];

// AI Toolkit steps-based pricing UI bounds (ClickUp 868k02ygt).
// `steps` is the primary length knob (drives pricing); `epochs` = number of saved
// checkpoints (1–20); `batchSize` defaults to 1, capped per ecosystem. The orchestrator
// clamps these server-side, so these are UX guard rails rather than the source of truth.
export const AI_TOOLKIT_EPOCHS = { default: 10, min: 1, max: 20 } as const;

// "Save every N steps" bounds — the secondary length knob. Kept here so the input config
// and the per-run seeds stay in sync (seeds must clamp to >= min, not 1).
export const AI_TOOLKIT_SAVE_EVERY = { default: 200, min: 50, max: 5000, step: 50 } as const;

/** Seed "Save every" so the run starts at ~AI_TOOLKIT_EPOCHS.default checkpoints, never
 *  below the input minimum even if the step default is small. */
export const aiToolkitSaveEveryDefault = (steps: number): number =>
  Math.max(AI_TOOLKIT_SAVE_EVERY.min, Math.round(steps / AI_TOOLKIT_EPOCHS.default));

export const aiToolkitStepDefault = (baseType: TrainingBaseModelType): number =>
  trainingStepDefault(baseType);

export const aiToolkitBatchMax = (baseType: TrainingBaseModelType): number => {
  if (baseType === 'sdxl' || baseType === 'sd15') return 4;
  if (baseType === 'zimage' || baseType === 'ernie' || baseType === 'flux2klein') return 2;
  return 1;
};

// LoRA file size per unit of network dim, in MB, from the median size of published trainings. Size is
// linear in dim but the per-dim cost depends on the architecture, so only measured types are listed.
// Same figures as the Training Studio's LORA_MB_PER_DIM.
const loraMbPerDim: Partial<Record<TrainingBaseModelType, number>> = {
  sdxl: 6.8,
  flux: 10.25,
  sd15: 1.125,
};

/** "At dim 32 the file is about 218MB (≈6.8MB per dim)." for a measured base type, else null. */
export const networkDimSizeHint = (
  baseType: TrainingBaseModelType,
  dim: number | undefined
): string | null => {
  const mbPerDim = loraMbPerDim[baseType];
  if (!mbPerDim || !dim || !Number.isFinite(dim) || dim <= 0) return null;
  const perDim = Math.round(mbPerDim * 10) / 10;
  return `At dim ${dim} the file is about ${Math.round(dim * mbPerDim)}MB (≈${perDim}MB per dim).`;
};

export const engineTypes = [
  'kohya',
  'rapid',
  'flux2-dev',
  'flux2-dev-edit',
  'musubi',
  'ai-toolkit',
] as const;
export type EngineTypes = (typeof engineTypes)[number];

export const optimizerTypes = ['AdamW8Bit', 'Adafactor', 'Prodigy', 'Automagic'] as const;
export type OptimizerTypes = (typeof optimizerTypes)[number];

export const loraTypes = ['lora'] as const; // LoCon Lycoris, LoHa Lycoris
export const lrSchedulerTypes = ['constant', 'cosine', 'cosine_with_restarts', 'linear'] as const;

// AI-Toolkit's own (lowercase) enums — the single source for the submit, whatif and stored-params
// schemas, so an optimizer can't be accepted by one and rejected or defaulted by another.
export const aiToolkitLrSchedulerTypes = [
  'constant',
  'constant_with_warmup',
  'cosine',
  'linear',
  'step',
] as const satisfies readonly NonNullable<AiToolkitTrainingInput['lrScheduler']>[];
export const aiToolkitOptimizerTypes = [
  'adamw',
  'adamw8bit',
  'adam8bit',
  'lion',
  'lion8bit',
  'adafactor',
  'adagrad',
  'prodigy',
  'prodigy8bit',
  'automagic',
] as const satisfies readonly NonNullable<AiToolkitTrainingInput['optimizerType']>[];

export const trainingModelInfo: {
  [key in TrainingDetailsBaseModelList]: {
    label: string;
    pretty: string;
    type: TrainingBaseModelType;
    description: string;
    air: string;
    baseModel: BaseModel;
    isNew: boolean;
    disabled?: boolean;
    aiToolkit?: {
      ecosystem: string;
      modelVariant?: string;
    };
  };
} = {
  sd_1_5: {
    label: 'Standard',
    pretty: 'SD 1.5',
    type: 'sd15',
    description: 'Useful for all purposes.',
    air: 'urn:air:sd1:checkpoint:civitai:127227@139180',
    baseModel: 'SD 1.5',
    isNew: false,
    aiToolkit: { ecosystem: 'sd1' },
  },
  anime: {
    label: 'Anime',
    pretty: 'Anime',
    type: 'sd15',
    description: 'Results will have an anime aesthetic.',
    air: 'urn:air:sd1:checkpoint:civitai:84586@89927',
    baseModel: 'SD 1.5',
    isNew: false,
    aiToolkit: { ecosystem: 'sd1' },
  },
  semi: {
    label: 'Semi-realistic',
    pretty: 'Semi Real',
    type: 'sd15',
    description: 'Results will be a blend of anime and realism.',
    air: 'urn:air:sd1:checkpoint:civitai:4384@128713',
    baseModel: 'SD 1.5',
    isNew: false,
    aiToolkit: { ecosystem: 'sd1' },
  },
  realistic: {
    label: 'Realistic',
    pretty: 'Realistic',
    type: 'sd15',
    description: 'Results will be extremely realistic.',
    air: 'urn:air:sd1:checkpoint:civitai:81458@132760',
    baseModel: 'SD 1.5',
    isNew: false,
    aiToolkit: { ecosystem: 'sd1' },
  },
  //
  sdxl: {
    label: 'Standard',
    pretty: 'SDXL',
    type: 'sdxl',
    description: 'Useful for all purposes, and uses SDXL.',
    air: 'urn:air:sdxl:checkpoint:civitai:101055@128078',
    baseModel: 'SDXL 1.0',
    isNew: false,
    aiToolkit: { ecosystem: 'sdxl' },
  },
  pony: {
    label: 'Pony',
    pretty: 'Pony',
    type: 'sdxl',
    description: 'Tailored to visuals of various anthro, feral, or humanoid species.',
    air: 'urn:air:sdxl:checkpoint:civitai:257749@290640',
    baseModel: 'Pony',
    isNew: false,
    aiToolkit: { ecosystem: 'sdxl' },
  },
  illustrious: {
    label: 'Illustrious',
    pretty: 'Illustrious',
    type: 'sdxl',
    description: 'Optimized for illustration and animation.',
    air: 'urn:air:sdxl:checkpoint:civitai:795765@889818',
    baseModel: 'Illustrious',
    isNew: false,
    aiToolkit: { ecosystem: 'sdxl' },
  },
  // NoobAI trains in the Training Studio only: disabled here, present so its runs publish as NoobAI.
  // No `aiToolkit`: that would make an SDXL step naming no AIR match this disabled entry and be refused.
  noobai_eps: {
    label: 'Eps 1.1',
    pretty: 'NoobAI Eps',
    type: 'sdxl',
    description: 'NoobAI-XL epsilon-prediction 1.1.',
    air: 'urn:air:sdxl:checkpoint:civitai:833294@1116447',
    baseModel: 'NoobAI',
    isNew: true,
    disabled: true,
  },
  noobai_vpred: {
    label: 'V-Pred 1.0',
    pretty: 'NoobAI V-Pred',
    type: 'sdxl',
    description: 'NoobAI-XL v-prediction 1.0 (Kohya only).',
    air: 'urn:air:sdxl:checkpoint:civitai:833294@1190596',
    baseModel: 'NoobAI',
    isNew: true,
    disabled: true,
  },
  //
  // sd3_medium: {
  //   label: 'Medium',
  //   pretty: 'SD 3.5 M',
  //   type: 'sd35',
  //   description: 'Designed for a balance of quality and efficiency.',
  //   air: 'urn:air:sd3:checkpoint:civitai:896953@1003708',
  //   baseModel: 'SD 3.5 Medium',
  //   isNew: false,
  // },
  // sd3_large: {
  //   label: 'Large',
  //   pretty: 'SD 3.5 L',
  //   type: 'sd35',
  //   description: 'Designed for high-quality images across diverse styles.',
  //   air: 'urn:air:sd3:checkpoint:civitai:878387@983309',
  //   baseModel: 'SD 3.5 Large',
  //   isNew: false,
  // },
  //
  flux_dev: {
    label: 'Dev',
    pretty: 'Flux',
    type: 'flux',
    description: 'High-quality images and accurate text.',
    air: 'urn:air:flux1:checkpoint:civitai:618692@691639',
    baseModel: 'Flux.1 D',
    isNew: false,
    aiToolkit: { ecosystem: 'flux1', modelVariant: 'dev' },
  },
  //
  hy_720_fp8: {
    label: '720p [fp8]',
    pretty: 'Hunyuan 720p [fp8]',
    type: 'hunyuan',
    description: 'Performant video generation.',
    // air: 'urn:air:hyv1:checkpoint:civitai:1167575@1314512',
    air: 'urn:air:hyv1:vae:huggingface:tencent/HunyuanVideo@main/hunyuan-video-t2v-720p/vae/pytorch_model.pt',
    baseModel: 'Hunyuan Video',
    isNew: false,
    aiToolkit: { ecosystem: 'wan' }, // Hunyuan uses wan ecosystem
  },
  wan_2_1_t2v_14b: {
    label: '2.1 T2V [14B]',
    pretty: 'Wan 2.1 T2V [14B]',
    type: 'wan',
    description: 'Performant and high quality video generation (for T2V).',
    air: 'urn:air:wanvideo:vae:huggingface:Wan-AI/Wan2.1-I2V-14B-720P@main/Wan2.1_VAE.pth', // actually t2v, uses HF
    baseModel: 'Wan Video 14B t2v',
    isNew: false,
    aiToolkit: { ecosystem: 'wan', modelVariant: '2.1' },
  },
  wan_2_1_i2v_14b_720p: {
    label: '2.1 I2V [14B, 720p]',
    pretty: 'Wan 2.1 I2V [14B, 720p]',
    type: 'wan',
    description: 'Performant and high quality video generation (for I2V).',
    air: 'urn:air:wanvideo:checkpoint:civitai:1329096@1501344',
    baseModel: 'Wan Video 14B i2v 720p',
    isNew: true,
    disabled: true, // TODO remove
    aiToolkit: { ecosystem: 'wan', modelVariant: '2.1' },
  },
  wan_2_2_t2v_a14b: {
    label: '2.2 T2V [A14B]',
    pretty: 'Wan 2.2 T2V [A14B]',
    type: 'wan',
    description: 'Latest Wan video generation with the 2.2 T2V A14B model.',
    air: 'urn:air:wanvideo-22-t2v-a14b:checkpoint:civitai:1817671@2114154',
    baseModel: 'Wan Video 2.2 T2V-A14B',
    isNew: true,
    aiToolkit: { ecosystem: 'wan', modelVariant: '2.2' },
  },
  //
  chroma: {
    label: '1.0 HD',
    pretty: 'Chroma',
    type: 'chroma',
    description: 'Open-Source, Uncensored, and Built for the Community',
    air: 'urn:air:chroma:checkpoint:civitai:1330309@2164239',
    baseModel: 'Chroma',
    isNew: false,
    aiToolkit: { ecosystem: 'chroma' },
  },
  //
  qwen_image: {
    label: 'Qwen-Image',
    pretty: 'Qwen-Image',
    type: 'qwen',
    description: 'High-quality image generation with advanced understanding.',
    air: 'urn:air:qwen:checkpoint:civitai:1864281@2110043',
    baseModel: 'Qwen',
    isNew: false,
    aiToolkit: { ecosystem: 'qwen' },
  },
  //
  zimageturbo: {
    label: 'Turbo',
    pretty: 'ZImageTurbo',
    type: 'zimage',
    description: 'High-speed image generation with turbo acceleration.',
    air: 'urn:air:zimageturbo:checkpoint:civitai:2168935@2442439',
    baseModel: 'ZImageTurbo',
    isNew: false,
    aiToolkit: { ecosystem: 'zimageturbo' },
  },
  zimagebase: {
    label: 'Base',
    pretty: 'ZImageBase',
    type: 'zimage',
    description: 'High-quality image generation with the ZImage Base model.',
    air: 'urn:air:zimagebase:checkpoint:civitai:2342797@2635223',
    baseModel: 'ZImageBase',
    isNew: false,
    aiToolkit: { ecosystem: 'zimagebase' },
  },
  //
  ernie: {
    label: 'Ernie',
    pretty: 'Ernie',
    type: 'ernie',
    description: "Baidu's ERNIE image generation model.",
    air: 'urn:air:ernie:checkpoint:civitai:2548387@2863858',
    baseModel: 'Ernie',
    isNew: false,
    aiToolkit: { ecosystem: 'ernie' },
  },
  //
  hidream_o1: {
    label: 'Standard',
    pretty: 'HiDream O1',
    type: 'hidream-o1',
    description: "HiDream.ai's 8B pixel-level unified transformer for text-to-image.",
    air: 'urn:air:hidreamo1:checkpoint:civitai:2618495@2939946',
    // Must match the canonical ecosystem key in basemodel.constants.ts
    // (`key: 'HiDream-O1'`). The value flows into ModelVersion.baseModel
    // on training completion and is then consumed by stringifyAIR; a space
    // here produces a malformed AIR (urn segments are colon-separated) and
    // the orchestrator's URN parser falls back to `unknown`, failing the
    // scan workflow with 400.
    baseModel: 'HiDream-O1',
    isNew: true,
    aiToolkit: { ecosystem: 'hidream-o1' },
  },
  //
  anima: {
    label: 'Base',
    pretty: 'Anima Base v1.0',
    type: 'anima',
    description: "CircleStone Labs' Anima image model (Base v1.0).",
    air: 'urn:air:anima:checkpoint:civitai:2458426@2945208',
    baseModel: 'Anima',
    isNew: true,
    aiToolkit: { ecosystem: 'anima' },
  },
  //
  boogu: {
    label: 'Base',
    pretty: 'Boogu Image 0.1 Base',
    type: 'boogu',
    description: "Boogu's unified multimodal image generation and editing model (Base v0.1).",
    // Placeholder AIR sourced from the orchestrator sample — replace with the canonical
    // civitai checkpoint URN once the Boogu base model is uploaded to the main site
    // (urn:air:boogu:checkpoint:civitai:<modelId>@<versionId>). Boogu is an AI-Toolkit-only
    // ecosystem, so this air is not sent as the orchestrator `model` (the orchestrator
    // resolves the base model from the ecosystem); it's used for UI display / getModel.
    air: 'urn:air:boogu:repository:huggingface:Boogu/Boogu-Image-0.1-Base@main.tar',
    baseModel: 'Boogu',
    isNew: true,
    aiToolkit: { ecosystem: 'boogu' },
  },
  //
  krea2: {
    label: 'Base',
    pretty: 'Krea 2',
    type: 'krea2',
    description: "Krea AI's in-house image generation model.",
    // Krea 2 is an AI-Toolkit-only ecosystem, so this AIR is NOT sent as the orchestrator
    // `model` (the orchestrator resolves the base model from the ecosystem); it's only used for
    // UI display / getModel. Points at a Krea 2 generation checkpoint.
    air: 'urn:air:krea2:checkpoint:civitai:2656567@2983022',
    baseModel: 'Krea 2',
    isNew: true,
    aiToolkit: { ecosystem: 'krea2' },
  },
  //
  mageflow: {
    label: 'Base',
    pretty: 'Mage-Flow 4B Base',
    type: 'mageflow',
    description: "Microsoft's 4B native-resolution image generation and editing model.",
    // Mage-Flow is an AI-Toolkit-only ecosystem, so this AIR is NOT sent as the orchestrator
    // `model` (the orchestrator resolves the base model from the ecosystem); it's only used for
    // UI display / getModel. Points at the locked Mage Flow generation checkpoint.
    air: 'urn:air:mageflow:checkpoint:civitai:2812690@3172038',
    baseModel: 'MageFlow',
    isNew: true,
    aiToolkit: { ecosystem: 'mageflow' },
  },
  //
  ideogram4: {
    label: 'Base',
    pretty: 'Ideogram 4.0',
    type: 'ideogram4',
    description: "Ideogram, Inc.'s text-to-image model with strong typography.",
    // Placeholder AIR from the licence's upstream repository — swap in the canonical
    // urn:air:ideogram4:checkpoint:civitai:<modelId>@<versionId> once Ideogram 4 is
    // uploaded here. Ideogram is AI-Toolkit-only, so this is never sent as the
    // orchestrator `model`; it's UI display / getModel only.
    air: 'urn:air:ideogram4:repository:huggingface:ideogram-ai/ideogram-4-nf4@main.tar',
    baseModel: 'Ideogram 4.0',
    isNew: true,
    // Not licensed for on-site training. Kept so existing LoRAs still resolve.
    disabled: true,
    aiToolkit: { ecosystem: 'ideogram4' },
  },
  //
  minimaxh3image: {
    label: 'Base',
    pretty: 'MiniMax H3 Image',
    type: 'minimaxh3image',
    description: "MiniMax's open-weights H3 image generation and editing model.",
    air: 'urn:air:minimaxh3image:repository:huggingface:Comfy-Org/MiniMax-H3-Image@892de7cb61df49753bf15145a711154803a355cb.tar',
    baseModel: 'MiniMax H3 Image',
    isNew: true,
    aiToolkit: {
      ecosystem: 'minimaxh3image' satisfies MiniMaxH3ImageAiToolkitTrainingInput['ecosystem'],
    },
  },
  //
  flux2klein_4b: {
    label: '4B Base',
    pretty: 'Flux.2 Klein 4B Base',
    type: 'flux2klein',
    description: 'Efficient 4B parameter Flux.2 Klein base model.',
    air: 'urn:air:flux2klein:checkpoint:civitai:2322332@2612552',
    baseModel: 'Flux.2 Klein 4B-base',
    isNew: false,
    aiToolkit: { ecosystem: 'flux2klein', modelVariant: '4b' },
  },
  flux2klein_9b: {
    label: '9B Base',
    pretty: 'Flux.2 Klein 9B Base',
    type: 'flux2klein',
    description: 'High-quality 9B parameter Flux.2 Klein base model.',
    air: 'urn:air:flux2klein:checkpoint:civitai:2322332@2612548',
    baseModel: 'Flux.2 Klein 9B-base',
    isNew: false,
    aiToolkit: { ecosystem: 'flux2klein', modelVariant: '9b' },
  },
  // Training Studio only: listed so its runs can be published as a model page, never trainable here.
  mossimage_base: {
    label: 'Base',
    pretty: 'MOSS Image Base',
    type: 'mossimage',
    description: 'OpenMOSS MOSS Image base model.',
    air: 'urn:air:mossimage:checkpoint:civitai:3005406@3409868',
    baseModel: 'MOSS Image',
    isNew: true,
    disabled: true,
    aiToolkit: { ecosystem: 'mossImage', modelVariant: 'base' },
  },
  mossimage_sft: {
    label: 'SFT',
    pretty: 'MOSS Image SFT',
    type: 'mossimage',
    description: 'OpenMOSS MOSS Image SFT model.',
    air: 'urn:air:mossimage:checkpoint:civitai:3005406@3409867',
    baseModel: 'MOSS Image',
    isNew: true,
    disabled: true,
    aiToolkit: { ecosystem: 'mossImage', modelVariant: 'sft' },
  },
  flux3klein: {
    label: 'Base',
    pretty: 'Flux.3 Klein',
    type: 'flux3klein',
    description: 'Flux.3 Klein base model.',
    air: 'urn:air:flux3klein:checkpoint:civitai:3003556@3407485',
    baseModel: 'Flux.3 Klein-base',
    isNew: true,
    disabled: true,
    aiToolkit: { ecosystem: 'flux3klein' },
  },
  //
  ltx2: {
    label: 'LTX2',
    pretty: 'LTX2',
    type: 'ltx2',
    description: 'Advanced video generation model.',
    air: 'urn:air:ltx2:checkpoint:civitai:2291192@2578325',
    baseModel: 'LTXV2',
    isNew: true,
    aiToolkit: { ecosystem: 'ltx2' },
  },
  ltx23: {
    label: '2.3',
    pretty: 'LTX 2.3',
    type: 'ltx23',
    description: 'Next generation LTX video model with improved quality.',
    air: 'urn:air:ltxv23:checkpoint:civitai:2445735@2749908',
    baseModel: 'LTXV 2.3',
    isNew: true,
    aiToolkit: { ecosystem: 'ltx23' },
  },
  ltx25: {
    label: '2.5',
    pretty: 'LTX 2.5',
    type: 'ltx25',
    description: 'Latest LTX video model with improved quality.',
    // Placeholder AIR — swap in the canonical civitai checkpoint URN
    // (urn:air:ltxv25:checkpoint:civitai:<modelId>@<versionId>) once LTX 2.5 is uploaded.
    // LTX 2.5 is AI-Toolkit-only, so this is not sent as the orchestrator `model` (the
    // ecosystem resolves the base model); it's used for UI display / getModel.
    air: 'urn:air:ltxv25:repository:huggingface:Lightricks/LTX-Video@main.tar',
    baseModel: 'LTXV 2.5',
    isNew: true,
    aiToolkit: { ecosystem: 'ltx25' },
  },
  minimaxh3: {
    label: 'Base',
    pretty: 'MiniMax H3',
    type: 'minimaxh3',
    description: "MiniMax's open-weights H3 (Hailuo) video generation model.",
    // Placeholder AIR — replace with the canonical civitai checkpoint URN once the
    // open-weights MiniMax H3 base is uploaded to the main site
    // (urn:air:minimaxh3:checkpoint:civitai:<modelId>@<versionId>). MiniMax H3 is an
    // AI-Toolkit-only ecosystem, so this air is not sent as the orchestrator `model`
    // (the orchestrator resolves the base model from the ecosystem); it's used for
    // UI display / getModel.
    air: 'urn:air:minimaxh3:repository:huggingface:MiniMaxAI/MiniMax-H3@main.tar',
    baseModel: 'MiniMax H3',
    isNew: true,
    aiToolkit: { ecosystem: 'minimaxh3' },
  },
  //
  flux2_dev: {
    label: 'Dev',
    pretty: 'Flux.2',
    type: 'flux2',
    description: 'Next generation high-quality image generation.',
    air: 'urn:air:flux2:checkpoint:civitai:2165902@2439067',
    baseModel: 'Flux.2 D',
    isNew: false,
  },
  //
  ming: {
    label: 'Base',
    pretty: 'Ming Image Design 0.1',
    type: 'ming',
    description: 'Train image styles and subjects with Ming Image Design.',
    air: 'urn:air:ming:checkpoint:civitai:2961930@3355635',
    baseModel: 'Ming Image Design 0.1',
    isNew: true,
    aiToolkit: { ecosystem: 'ming' satisfies MingAiToolkitTrainingInput['ecosystem'] },
  },
  qwen21: {
    label: 'Base',
    pretty: 'Qwen 2.1',
    type: 'qwen21',
    description: 'Train image styles and subjects with Qwen Image 2.1.',
    air: 'urn:air:qwen21:checkpoint:civitai:2954443@3352534',
    baseModel: 'Qwen 2.1',
    isNew: true,
    aiToolkit: { ecosystem: 'qwen21' satisfies Qwen21AiToolkitTrainingInput['ecosystem'] },
  },
  fibo2: {
    label: 'Dev',
    pretty: 'Fibo 2.0 Dev',
    type: 'fibo2',
    description: 'Train image styles and subjects with Bria Fibo 2.0 Dev.',
    air: 'urn:air:fibo2:diffusionmodel:civitai:3050642@3469179',
    baseModel: 'Fibo 2.0',
    isNew: true,
    aiToolkit: { ecosystem: 'fibo2' satisfies Fibo2AiToolkitTrainingInput['ecosystem'] },
  },
  yue2: {
    label: 'Base',
    pretty: 'YuE2',
    type: 'yue2',
    description: 'Train music styles with YuE2 using audio captions and lyrics.',
    air: 'urn:air:yue2:checkpoint:civitai:2944296@3337846',
    baseModel: 'YuE2',
    isNew: true,
    aiToolkit: { ecosystem: 'yue2' satisfies YuE2AiToolkitTrainingInput['ecosystem'] },
  },
  acestep_15: {
    label: '1.5 (3.5B)',
    pretty: 'ACE-Step 1.5',
    type: 'acestep15',
    description: 'ACE-Step 1.5 audio diffusion model for music generation training.',
    air: 'urn:air:ace:checkpoint:civitai:2549270@2864864',
    baseModel: 'ACE Audio',
    isNew: true,
    aiToolkit: { ecosystem: 'ace_step_15' },
  },
  acestep_15_xl_base: {
    label: 'XL Base (4B)',
    pretty: 'ACE-Step 1.5 XL Base',
    type: 'acestep15xl',
    description: 'ACE-Step 1.5 XL Base 4B audio diffusion model.',
    air: 'urn:air:ace:checkpoint:civitai:2549270@2864892',
    baseModel: 'ACE Audio',
    isNew: true,
    aiToolkit: { ecosystem: 'ace_step_15_xl', modelVariant: 'base' },
  },
  acestep_15_xl_sft: {
    label: 'XL SFT (4B)',
    pretty: 'ACE-Step 1.5 XL SFT',
    type: 'acestep15xl',
    description: 'ACE-Step 1.5 XL SFT (supervised fine-tuned) 4B audio diffusion model.',
    air: 'urn:air:ace:checkpoint:civitai:2549270@2864917',
    baseModel: 'ACE Audio',
    isNew: true,
    aiToolkit: { ecosystem: 'ace_step_15_xl', modelVariant: 'sft' },
  },
  // flux2_dev_edit: {
  //   label: 'Dev Edit',
  //   pretty: 'Flux.2 Edit',
  //   type: 'flux2',
  //   description: 'Next generation image editing and generation.',
  //   air: 'urn:air:flux2:checkpoint:civitai:2165902@2439067',
  //   baseModel: 'Flux.2 D',
  //   isNew: true,
  // },
};

export const rapidEta = 5;

/** The image and video entries a training-data zip is read for. */
export function isTrainingMediaEntry(zname: string) {
  if (zname.endsWith('/') || zname.startsWith('__MACOSX/') || zname.endsWith('.DS_STORE'))
    return false;
  const mimeType = getMimeTypeFromExt(getFileExtension(zname));
  return !!mimeType && !!MEDIA_TYPE[mimeType];
}

export async function unzipTrainingData<T = void>(
  zData: JSZip,
  cb: (args: { imgBlob: Blob; filename: string; fileExt: string }) => Promise<T> | T
) {
  return (
    await Promise.all(
      Object.entries(zData.files).map(async ([zname, zf]) => {
        if (zf.dir || !isTrainingMediaEntry(zname)) return;

        const fileExt = getFileExtension(zname);
        const imgBlob = await zf.async('blob');
        return cb({ imgBlob, filename: zname, fileExt });
      })
    )
  ).filter(isDefined);
}

export const isValidRapid = (baseModel: TrainingBaseModelType, engine: EngineTypes) => {
  // Flux1 rapid engine
  if (baseModel === 'flux' && engine === 'rapid') return true;
  // Flux2 uses its own rapid-like engines
  if (baseModel === 'flux2' && (engine === 'flux2-dev' || engine === 'flux2-dev-edit')) return true;
  return false;
};

export const isInvalidRapid = (baseModel: TrainingBaseModelType, engine: EngineTypes) => {
  // Rapid engine is only valid for Flux1
  if (engine === 'rapid' && baseModel !== 'flux') return true;
  // Flux2 engines are only valid for Flux2
  if ((engine === 'flux2-dev' || engine === 'flux2-dev-edit') && baseModel !== 'flux2') return true;
  return false;
};

export const getTrainingFields = {
  getModel: (model: string) => {
    return model in trainingModelInfo
      ? trainingModelInfo[model as keyof typeof trainingModelInfo].air
      : model;
  },
  getPriority: (isPriority: boolean) => {
    return isPriority ? OrchPriorityTypes.Normal : OrchPriorityTypes.Low;
  },
  getEngine: (engine: TrainingDetailsParams['engine']) => {
    switch (engine) {
      case 'rapid':
        return OrchEngineTypes.Rapid;
      case 'flux2-dev':
        return OrchEngineTypes.Flux2Dev;
      case 'flux2-dev-edit':
        return OrchEngineTypes.Flux2DevEdit;
      case 'musubi':
        return OrchEngineTypes.Musubi;
      case 'ai-toolkit':
        return OrchEngineTypes.AiToolkit;
      default:
        return OrchEngineTypes.Kohya;
    }
  },
};

/**
 * Map from TrainingBaseModelType to the AI Toolkit ecosystem string.
 * Used as a fallback for custom models where the base model key
 * is an AIR URN rather than a key in trainingModelInfo.
 */
const baseTypeToEcosystem: Partial<Record<TrainingBaseModelType, string>> = {
  sd15: 'sd1',
  sdxl: 'sdxl',
  flux: 'flux1',
  sd35: 'sd3',
  hunyuan: 'wan',
  wan: 'wan',
  chroma: 'chroma',
  qwen: 'qwen',
  zimage: 'zimageturbo',
  ernie: 'ernie',
  flux2klein: 'flux2klein',
  ltx2: 'ltx2',
  ltx23: 'ltx23',
  ltx25: 'ltx25',
  minimaxh3: 'minimaxh3',
  minimaxh3image: 'minimaxh3image',
  'hidream-o1': 'hidream-o1',
  anima: 'anima',
  boogu: 'boogu',
  krea2: 'krea2',
  mageflow: 'mageflow',
  ideogram4: 'ideogram4',
  ming: 'ming',
  qwen21: 'qwen21',
  fibo2: 'fibo2',
  yue2: 'yue2',
  acestep15: 'ace_step_15',
  acestep15xl: 'ace_step_15_xl',
};

/**
 * A base model outside `trainingModelInfo` is a user-supplied AIR, shown as "Custom" on the
 * submit screen and the model select.
 */
export function prettyTrainingBaseModel(baseModel: string | undefined | null): string | null {
  if (!baseModel) return null;
  return baseModel in trainingModelInfo
    ? trainingModelInfo[baseModel as TrainingDetailsBaseModelList].pretty
    : 'Custom';
}

/**
 * Get AI Toolkit ecosystem for a training model
 * Reads from the centralized trainingModelInfo structure.
 * Falls back to baseType mapping for custom models where
 * baseModel is an AIR URN instead of a trainingModelInfo key.
 */
export function getAiToolkitEcosystem(
  baseModel: string,
  baseType?: TrainingBaseModelType
): string | null {
  const modelInfo = trainingModelInfo[baseModel as TrainingDetailsBaseModelList];

  if (modelInfo?.aiToolkit) {
    return modelInfo.aiToolkit.ecosystem;
  }

  // Fallback for custom models: derive ecosystem from baseType
  if (baseType) {
    const ecosystem = baseTypeToEcosystem[baseType];
    if (ecosystem) return ecosystem;
  }

  console.warn(`No AI Toolkit ecosystem configured for: ${baseModel}`);
  return null;
}

/** The site ecosystem whose licence a catalog entry trains under, when it has one. */
export function trainingLicenseEcosystem(baseModel: string | undefined): string | undefined {
  const ecosystem =
    trainingModelInfo[baseModel as TrainingDetailsBaseModelList]?.aiToolkit?.ecosystem;
  return getTrainingLicenseTerms(ecosystem)?.ecosystems[0];
}

/**
 * Get AI Toolkit model variant for a training model
 * Reads from the centralized trainingModelInfo structure
 */
export function getAiToolkitModelVariant(
  baseModel: TrainingDetailsBaseModelList
): string | undefined {
  // Custom models (AIR URNs or civitai:xxx@yyy format) don't have variants
  if (typeof baseModel === 'string' && baseModel.includes('civitai:')) {
    return undefined;
  }

  const modelInfo = trainingModelInfo[baseModel as TrainingDetailsBaseModelList];
  return modelInfo?.aiToolkit?.modelVariant;
}

/**
 * Map from TrainingBaseModelType to the per-model AI Toolkit feature flag key.
 * Only includes models where AI Toolkit is optional — mandatory models are gated by their own
 * rollout flags (trainingRolloutFlagByType).
 */
const aiToolkitFlagByBaseType: Partial<Record<TrainingBaseModelType, string>> = {
  sd15: 'aiToolkitSd15',
  sdxl: 'aiToolkitSdxl',
  flux: 'aiToolkitFlux',
  sd35: 'aiToolkitSd35',
  hunyuan: 'aiToolkitHunyuan',
  wan: 'aiToolkitWan',
  chroma: 'aiToolkitChroma',
};

/**
 * Check if AI Toolkit is enabled for a base model type, using feature flags.
 * Mandatory AI Toolkit models always return true (gated elsewhere by their own flags).
 * Optional models check their per-model Flipt boolean flag.
 */
export const isAiToolkitEnabled = (
  baseType: TrainingBaseModelType,
  features: Record<string, boolean>
): boolean => {
  if (isAiToolkitMandatory(baseType)) return true;
  // When aiToolkitDefaultSd is on, AI Toolkit is enabled (and default) for sd15/sdxl
  if ((baseType === 'sd15' || baseType === 'sdxl') && features.aiToolkitDefaultSd) return true;
  const flagKey = aiToolkitFlagByBaseType[baseType];
  return flagKey ? !!features[flagKey] : false;
};

// Base model types trained on short, comma-separated tags (legacy kohya SD1.5/SDXL).
// Every other base type — the AI-Toolkit image ecosystems, video, and audio — trains on
// natural-language captions, so caption preference is the complement rather than a second
// hand-maintained list that would drift as models are added.
export const tagLabelBaseTypes: TrainingBaseModelType[] = ['sd15', 'sdxl'];

export const baseTypePrefersCaptions = (baseType: TrainingBaseModelType): boolean =>
  !(tagLabelBaseTypes as readonly string[]).includes(baseType);

// Check if base model supports AI Toolkit
export const isAiToolkitSupported = (baseType: TrainingBaseModelType): boolean => {
  // AI Toolkit supports these base model types (flux2 is not included - it only uses rapid)
  const supportedTypes: TrainingBaseModelType[] = [
    'sd15',
    'sdxl',
    'flux',
    'sd35',
    'hunyuan',
    'wan',
    'chroma',
    'qwen',
    'zimage',
    'ernie',
    'flux2klein',
    'ltx2',
    'ltx23',
    'ltx25',
    'minimaxh3',
    'minimaxh3image',
    'hidream-o1',
    'anima',
    'boogu',
    'krea2',
    'mageflow',
    'ideogram4',
    'ming',
    'qwen21',
    'fibo2',
    'acestep15',
    'acestep15xl',
    'yue2',
  ];
  return supportedTypes.includes(baseType);
};

// Check if AI Toolkit is mandatory (cannot use other engines)
export const isAiToolkitMandatory = (baseType: TrainingBaseModelType): boolean => {
  const mandatoryTypes: TrainingBaseModelType[] = [
    'qwen',
    'zimage',
    'ernie',
    'flux2klein',
    'ltx2',
    'ltx23',
    'ltx25',
    'minimaxh3',
    'minimaxh3image',
    'hidream-o1',
    'anima',
    'boogu',
    'krea2',
    'mageflow',
    'ideogram4',
    'ming',
    'qwen21',
    'fibo2',
    'acestep15',
    'acestep15xl',
    'yue2',
  ];
  return mandatoryTypes.includes(baseType);
};

/**
 * True when every catalog entry for this base type, or for this AI Toolkit ecosystem, is disabled.
 * The form hides such a type entirely, but a custom-model run names an AIR rather than a catalog key,
 * so the per-key `disabled` check alone would let it through.
 */
export const isRetiredTrainingTarget = ({
  baseModelType,
  ecosystem,
}: {
  baseModelType: string;
  ecosystem?: string;
}): boolean => {
  const entries = Object.values(trainingModelInfo);
  const allDisabled = (matching: typeof entries) =>
    matching.length > 0 && matching.every((v) => v.disabled === true);
  return (
    allDisabled(entries.filter((v) => v.type === baseModelType)) ||
    (!!ecosystem && allDisabled(entries.filter((v) => v.aiToolkit?.ecosystem === ecosystem)))
  );
};

export const isAudioTrainingBaseType = (baseType: TrainingBaseModelType): boolean => {
  return (trainingBaseModelTypesAudio as readonly string[]).includes(baseType);
};

/**
 * The rollout flag of each AI Toolkit-mandatory base type. isAiToolkitEnabled passes those types
 * whatever the flags say, so every submit path enforces these through trainingRolloutRefusal. The
 * ACE-Step types have no flag of their own; audioTraining gates them with every audio type.
 */
export const trainingRolloutFlagByType = {
  qwen: 'qwenTraining',
  ernie: 'ernieTraining',
  flux2klein: 'fluxTwoKleinTraining',
  ltx2: 'ltx2Training',
  ltx23: 'ltx23Training',
  ltx25: 'ltx25Training',
  minimaxh3: 'minimaxh3Training',
  minimaxh3image: 'minimaxh3ImageTraining',
  'hidream-o1': 'hidreamO1Training',
  anima: 'animaTraining',
  boogu: 'booguTraining',
  krea2: 'krea2Training',
  mageflow: 'mageflowTraining',
  ideogram4: 'ideogram4Training',
  ming: 'mingTraining',
  qwen21: 'qwen21Training',
  fibo2: 'fibo2Training',
  yue2: 'yue2Training',
} as const satisfies Partial<Record<TrainingBaseModelType, FeatureFlagKey>>;

// ZImage is one base type with two catalog entries under two flags, told apart by ecosystem.
const trainingRolloutFlagByEcosystem: Record<string, FeatureFlagKey> = {
  zimageturbo: 'zimageturboTraining',
  zimagebase: 'zimagebaseTraining',
};

/**
 * Why a run may not be submitted under the user's rollout flags, or null when it may. `types` is
 * every base type the run trains: the caller-written baseModelType alone can be anything, so pass
 * the catalog entry's type and the type of the params' AI Toolkit ecosystem with it.
 */
export function trainingRolloutRefusal(
  { types, ecosystem }: { types: readonly TrainingBaseModelType[]; ecosystem?: string },
  features: Partial<Record<string, boolean>>
): string | null {
  const notEnabled = (name: string | undefined) =>
    `${name ?? 'This base model'} training is not currently enabled.`;
  const prettyOf = (
    match: (info: (typeof trainingModelInfo)[keyof typeof trainingModelInfo]) => boolean
  ) => Object.values(trainingModelInfo).find(match)?.pretty;

  if (types.some(isAudioTrainingBaseType) && !features.audioTraining)
    return 'Audio training is not currently enabled.';
  for (const type of types) {
    if (type === 'zimage') {
      if (!features.zimageturboTraining && !features.zimagebaseTraining)
        return notEnabled(prettyOf((info) => info.type === type));
      continue;
    }
    const flag = (trainingRolloutFlagByType as Partial<Record<string, FeatureFlagKey>>)[type];
    if (flag && !features[flag]) return notEnabled(prettyOf((info) => info.type === type));
  }
  const ecosystemFlag = ecosystem ? trainingRolloutFlagByEcosystem[ecosystem] : undefined;
  if (ecosystemFlag && !features[ecosystemFlag])
    return notEnabled(prettyOf((info) => info.aiToolkit?.ecosystem === ecosystem));
  return null;
}

// Get default engine for base type
// Pass features to enable feature-flag-driven defaults (e.g. aiToolkitDefaultSd)
export const getDefaultEngine = (
  baseType: TrainingBaseModelType,
  baseModel?: string,
  features?: Record<string, boolean>,
  opts?: { ignoreDefaultPreference?: boolean }
): EngineTypes => {
  if (
    baseType === 'ming' ||
    baseType === 'qwen21' ||
    baseType === 'fibo2' ||
    baseType === 'yue2' ||
    baseType === 'minimaxh3image'
  )
    return 'ai-toolkit';
  if (baseType === 'qwen') return 'ai-toolkit'; // Qwen requires AI Toolkit
  if (baseType === 'zimage') return 'ai-toolkit'; // ZImage (Turbo/Base) requires AI Toolkit
  if (baseType === 'ernie') return 'ai-toolkit'; // Ernie requires AI Toolkit
  if (baseType === 'flux2klein') return 'ai-toolkit'; // Flux2 Klein requires AI Toolkit
  if (baseType === 'ltx2') return 'ai-toolkit'; // LTX2 requires AI Toolkit
  if (baseType === 'ltx23') return 'ai-toolkit'; // LTX 2.3 requires AI Toolkit
  if (baseType === 'ltx25') return 'ai-toolkit'; // LTX 2.5 requires AI Toolkit
  if (baseType === 'minimaxh3') return 'ai-toolkit'; // MiniMax H3 requires AI Toolkit
  if (baseType === 'hidream-o1') return 'ai-toolkit'; // HiDream O1 requires AI Toolkit
  if (baseType === 'anima') return 'ai-toolkit'; // Anima requires AI Toolkit
  if (baseType === 'boogu') return 'ai-toolkit'; // Boogu requires AI Toolkit
  if (baseType === 'krea2') return 'ai-toolkit'; // Krea 2 requires AI Toolkit
  if (baseType === 'mageflow') return 'ai-toolkit'; // Mage-Flow requires AI Toolkit
  if (baseType === 'ideogram4') return 'ai-toolkit'; // Ideogram 4 requires AI Toolkit
  if (baseType === 'acestep15' || baseType === 'acestep15xl') return 'ai-toolkit'; // Audio models require AI Toolkit
  if (baseType === 'wan') return 'ai-toolkit'; // Wan defaults to AI Toolkit
  if (baseType === 'hunyuan') return 'musubi';
  // Flux2 uses its own rapid-like engines based on the specific model
  if (baseType === 'flux2') {
    if (baseModel === 'flux2_dev_edit') return 'flux2-dev-edit';
    return 'flux2-dev'; // Default for flux2_dev
  }
  // When flag is on, default sd15/sdxl to ai-toolkit
  // Skipped when caller is computing a fallback after user explicitly toggled AT off
  if (
    !opts?.ignoreDefaultPreference &&
    (baseType === 'sd15' || baseType === 'sdxl') &&
    features?.aiToolkitDefaultSd
  ) {
    return 'ai-toolkit';
  }
  // When Kohya is disabled via Flipt, pick best available fallback
  if (features && !features.kohyaTraining) {
    if (baseType === 'flux') return isAiToolkitEnabled('flux', features) ? 'ai-toolkit' : 'rapid';
    // For other models, use AI Toolkit if available
    if (isAiToolkitEnabled(baseType, features)) return 'ai-toolkit';
    // Last resort — ai-toolkit even if not flagged (better than broken kohya)
    return 'ai-toolkit';
  }
  return 'kohya';
};

// Check if Kohya engine is enabled via feature flags
export const isKohyaEnabled = (features: Record<string, boolean>): boolean => {
  return !!features.kohyaTraining;
};

// Check if AI Toolkit is valid for the model
export const isValidAiToolkit = (
  baseModel: TrainingBaseModelType,
  engine: EngineTypes
): boolean => {
  return isAiToolkitSupported(baseModel) && engine === 'ai-toolkit';
};

// Check if AI Toolkit is invalid for the model
export const isInvalidAiToolkit = (
  baseModel: TrainingBaseModelType,
  engine: EngineTypes
): boolean => {
  return !isAiToolkitSupported(baseModel) && engine === 'ai-toolkit';
};

// Check if sample prompts are required for training
// This includes AI Toolkit mandatory models and Flux2
export const isSamplePromptsRequired = (
  baseType: TrainingBaseModelType,
  engine?: EngineTypes
): boolean => {
  // AI Toolkit mandatory models always require sample prompts
  if (isAiToolkitMandatory(baseType)) return true;
  // Flux2 requires sample prompts
  if (baseType === 'flux2') return true;
  // AI Toolkit engine requires sample prompts
  if (engine === 'ai-toolkit') return true;
  return false;
};

// TODO get this back from the dryRun
export const discountInfo = {
  amt: 0,
  bannerId: '9-13-24',
  endDate: '2024-09-28 00:00:00',
  message: 'Flux-Dev Rapid Training',
};

export type AudioSampleOverride = {
  lyrics?: string;
  duration?: number;
  bpm?: number;
  timeSignature?: string;
  language?: string;
  key?: string;
  instrumentalWeight?: number;
  vocalWeight?: number;
  steps?: number;
  cfg?: number;
};

export type ParsedAudioCaption = {
  caption?: string;
  lyrics?: string;
  duration?: number;
  language?: string;
};

const extractTag = (input: string, tag: string): string | undefined => {
  const re = new RegExp(`<${tag}>\\s*([\\s\\S]*?)\\s*<\\/${tag}>`, 'i');
  const m = input.match(re);
  return m ? m[1].trim() : undefined;
};

/** Parse the XML-tagged audio caption emitted by the audioCaptioning step.
 *  Returns plain fields when present; ignores `<LANGUAGE>unknown</LANGUAGE>` and
 *  non-numeric `<DURATION>` values so callers don't need to re-validate. */
export const parseAudioCaption = (text: string | undefined | null): ParsedAudioCaption => {
  if (!text) return {};
  const result: ParsedAudioCaption = {};
  const caption = extractTag(text, 'CAPTION');
  if (caption) result.caption = caption;
  const lyrics = extractTag(text, 'LYRICS');
  if (lyrics) result.lyrics = lyrics;
  const duration = extractTag(text, 'DURATION');
  if (duration) {
    const n = Number(duration);
    if (Number.isFinite(n) && n > 0) result.duration = n;
  }
  const language = extractTag(text, 'LANGUAGE');
  if (language && language.toLowerCase() !== 'unknown') result.language = language;
  return result;
};

const FIELD_LABELS: Record<string, string> = {
  samplesOverrides: 'Sample overrides',
  samplePrompts: 'Sample prompts',
  trainingDetails: 'Training details',
  lyrics: 'Lyrics',
  duration: 'Duration',
  bpm: 'BPM',
  timeSignature: 'Time signature',
  language: 'Language',
  key: 'Key',
  instrumentalWeight: 'Instrumental weight',
  vocalWeight: 'Vocal weight',
  steps: 'Steps',
  cfg: 'CFG',
  params: 'Parameters',
  baseModel: 'Base model',
  baseModelType: 'Base model type',
  negativePrompt: 'Negative prompt',
};

const humanizePathSegment = (segment: string | number, index: number): string => {
  if (typeof segment === 'number') {
    // Sample override / prompt indices are far more useful as "#1" than "[0]".
    return `#${segment + 1}`;
  }
  if (index === 0 && (segment === 'trainingDetails' || segment === 'params')) {
    // Hide the top-level wrapper since the user doesn't think in those terms.
    return '';
  }
  return FIELD_LABELS[segment] ?? segment;
};

type ZodLikeIssue = { path?: Array<string | number>; message?: string };

/** Try to convert a TRPC/zod error.message (which is often a JSON-encoded
 *  array of zod issues) into a human-readable list of `{ message }` items.
 *  Returns `null` when the message isn't a zod payload so callers can fall
 *  back to the raw text. */
export const formatTrainingValidationError = (
  raw: string | undefined | null
): { message: string }[] | null => {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  const issues = parsed as ZodLikeIssue[];
  const lines = issues
    .map((issue) => {
      const path = (issue.path ?? [])
        .map((seg, i) => humanizePathSegment(seg, i))
        .filter((s) => s.length > 0)
        .join(' → ');
      const message = issue.message?.trim() || 'Invalid value';
      return path ? { message: `${path}: ${message}` } : { message };
    })
    // De-dupe identical lines (zod can emit the same issue twice across unions).
    .filter((line, i, arr) => arr.findIndex((l) => l.message === line.message) === i);
  return lines.length > 0 ? lines : null;
};

export function isHeldForTrainingReview(
  status: TrainingStatus | null | undefined,
  trainingResults: unknown
): boolean {
  return (
    status === TrainingStatus.Paused &&
    (trainingResults as { heldForReview?: unknown } | null | undefined)?.heldForReview === true
  );
}
