/**
 * Workflow Configurations
 *
 * Unified workflow definitions with metadata and node configurations.
 * Workflow keys follow the format: {input}2{output}:{variant}
 *
 * Examples:
 *   txt2img           - text to image creation
 *   img2img           - image to image (SD family)
 *   img2img:edit      - image editing (Qwen, Flux Kontext, etc.)
 *   txt2vid           - text to video
 *   img2vid           - image to video
 */

import {
  ECO,
  ecosystemByKey,
  ecosystemById,
  getEcosystemSupport,
} from '~/shared/constants/basemodel.constants';
import type { OutputType } from './types';
// Import version-id constants from the leaf module, NOT the *-graph files. The
// graphs import helpers from this file, so importing them back here would form a
// graph <-> config/workflows cycle (the cause of "X is undefined" at module-eval).
import {
  flux3VideoVersionIds,
  grokVersionIds,
  happyHorseVersionIds,
  klingVersionIds,
  minimaxVersionIds,
  viduVersionIds,
} from '~/shared/generation/version-ids';
import {
  OUTPUT_USES,
  type WorkflowCategory,
  type WorkflowConfig,
  type WorkflowConfigs,
  type WorkflowGroup,
} from './types';

// Re-export types for convenience
export type { WorkflowCategory };

// =============================================================================
// Ecosystem ID Groups
// =============================================================================

/** SD family ecosystem IDs */
const SD_FAMILY_IDS = [ECO.SD1, ECO.SDXL, ECO.Pony, ECO.Illustrious, ECO.NoobAI];

/** Image ecosystems that support image:edit (accept optional/required images for editing) */
const EDIT_IMG_IDS = [
  ECO.Qwen,
  ECO.Qwen2,
  ECO.Qwen21,
  ECO.Qwen3,
  ECO.Seedream,
  ECO.NanoBanana,
  ECO.Flux3,
  ECO.OpenAI,
  ECO.Flux2,
  ECO.Flux2Klein_9B,
  ECO.Flux2Klein_9B_base,
  ECO.Flux2Klein_4B,
  ECO.Flux2Klein_4B_base,
  ECO.Flux3Klein,
  ECO.Flux3Klein_base,
  ECO.Flux1Kontext,
  ECO.Grok,
  ECO.WanImage27,
  ECO.HiDreamO1,
  ECO.MAI,
  ECO.Boogu,
  ECO.Ideogram,
  ECO.MuseImage,
  ECO.MageFlow,
  ECO.Krea2,
  ECO.Krea3,
  ECO.Ming,
  ECO.MiniMaxH3Image,
  ECO.Fibo2,
];

/** Image ecosystems that support image:create */
const TXT2IMG_IDS = [
  // SD family
  ECO.SD1,
  ECO.SDXL,
  ECO.Pony,
  ECO.Illustrious,
  ECO.NoobAI,
  // Flux family
  ECO.Flux1,
  ECO.FluxKrea,
  ECO.Flux1Kontext,
  ECO.Flux2,
  ECO.Flux2Klein_9B,
  ECO.Flux3,
  ECO.Flux2Klein_9B_base,
  ECO.Flux2Klein_4B,
  ECO.Flux2Klein_4B_base,
  ECO.Flux3Klein,
  ECO.Flux3Klein_base,
  // Other image ecosystems
  ECO.Anima,
  ECO.MossImage,
  ECO.Chroma,
  ECO.Qwen,
  ECO.Qwen2,
  ECO.Qwen21,
  ECO.Qwen3,
  ECO.HiDream,
  ECO.HiDreamO1,
  ECO.NanoBanana,
  ECO.OpenAI,
  ECO.Seedream,
  ECO.PonyV7,
  ECO.ZImageTurbo,
  ECO.ZImageBase,
  ECO.Grok,
  ECO.WanImage27,
  ECO.Ernie,
  ECO.Ideogram,
  ECO.Lens,
  ECO.Krea2,
  ECO.Krea3,
  ECO.MAI,
  ECO.Boogu,
  ECO.MuseImage,
  ECO.MageFlow,
  ECO.Ming,
  ECO.MiniMaxH3Image,
  ECO.Fibo2,
];

/** Video ecosystems that support video:create */
const TXT2VID_IDS = [
  ECO.HyV1,
  ECO.LTXV2,
  ECO.LTXV23,
  ECO.LTXV25,
  ECO.WanVideo14B_T2V,
  ECO.WanVideo22_TI2V_5B,
  ECO.WanVideo22_T2V_A14B,
  ECO.WanVideo25_T2V,
  ECO.WanVideo27,
  ECO.WanVideo30,
  ECO.Veo3,
  ECO.GeminiOmni,
  ECO.Vidu,
  ECO.MiniMaxH3,
  ECO.Kling,
  // ECO.Haiper,
  // ECO.Lightricks,
  ECO.Grok,
  ECO.Seedance,
  ECO.HappyHorse,
  ECO.HappyWan,
  ECO.Flux3Video,
  ECO.MuseVideo,
];

/** I2V-only Wan ecosystems (no T2V support) — added to video:create with required images */
const I2V_ONLY_IDS = [
  ECO.WanVideo14B_I2V_480p,
  ECO.WanVideo14B_I2V_720p,
  ECO.WanVideo22_I2V_A14B,
  ECO.WanVideo25_I2V,
];

/** All Wan ecosystem IDs (T2V + I2V) — used for workflow group overrides */
const WAN_ALL_IDS = [
  ECO.WanVideo14B_T2V,
  ECO.WanVideo22_TI2V_5B,
  ECO.WanVideo22_T2V_A14B,
  ECO.WanVideo25_T2V,
  ...I2V_ONLY_IDS,
];

// =============================================================================
// Workflow Configs
// =============================================================================

export const workflowConfigs: WorkflowConfigs = {
  // ===========================================================================
  // Image Creation Workflows
  // ===========================================================================

  txt2img: {
    outputUses: OUTPUT_USES,
    label: 'Create Image',
    modeLabel: 'Text to Image',
    description: 'Generate an AI image from text',
    category: 'image',
    ecosystemIds: TXT2IMG_IDS,
    // Grok v1.5 is video-only.
    excludeModelVersionIds: [grokVersionIds['v1.5']],
  },

  'txt2img:draft': {
    outputUses: OUTPUT_USES,
    label: 'Draft',
    description: 'Fast generation for quick iterations',
    category: 'image',
    ecosystemIds: [...SD_FAMILY_IDS, ECO.Flux1],
  },

  'txt2img:face-fix': {
    outputUses: OUTPUT_USES,
    label: 'Create + Face Fix',
    modeLabel: 'Text to Image',
    description: 'Generate with automatic face correction',
    category: 'image',
    ecosystemIds: SD_FAMILY_IDS,
  },

  'txt2img:hires-fix': {
    outputUses: OUTPUT_USES,
    label: 'Create + Hires Fix',
    modeLabel: 'Text to Image',
    description: 'Generate with upscaling for higher detail',
    category: 'image',
    ecosystemIds: SD_FAMILY_IDS,
  },

  img2img: {
    outputUses: OUTPUT_USES,
    label: 'Image Variations',
    description: 'Generate a variation of an existing image',
    category: 'image',
    ecosystemIds: SD_FAMILY_IDS,
  },

  'img2img:edit': {
    outputUses: OUTPUT_USES,
    label: 'Image to Image',
    description: 'Generate or edit using reference images',
    category: 'image',
    ecosystemIds: EDIT_IMG_IDS,
    excludeModelVersionIds: [grokVersionIds['v1.5']],
  },

  'img2img:face-fix': {
    outputUses: OUTPUT_USES,
    label: 'Image Face Fix',
    modeLabel: 'Image to Image',
    description: 'Fix faces in an existing image',
    category: 'image',
    ecosystemIds: SD_FAMILY_IDS,
  },

  'img2img:hires-fix': {
    outputUses: OUTPUT_USES,
    label: 'Image Hires Fix',
    modeLabel: 'Image to Image',
    description: 'Hires fix from an existing image',
    category: 'image',
    ecosystemIds: SD_FAMILY_IDS,
  },

  // ===========================================================================
  // Image Enhancement Workflows (Standalone)
  // ===========================================================================

  'img2img:upscale': {
    outputUses: OUTPUT_USES,
    label: 'Upscale',
    description: 'Increase image resolution',
    category: 'image',
    enhancement: true,
    returnAfterSubmit: true,
    showBackButton: true,
    ecosystemIds: [ECO.Upscaler],
  },

  'img2img:remove-background': {
    outputUses: OUTPUT_USES,
    label: 'Remove Background',
    description: 'Remove the background from an image',
    category: 'image',
    enhancement: true,
    returnAfterSubmit: true,
    showBackButton: true,
    ecosystemIds: [],
    memberOnly: true,
  },

  'img2img:preprocess': {
    outputUses: OUTPUT_USES,
    label: 'Control Preprocessor',
    description: 'Run a ControlNet preprocessor on an image (canny, openpose, depth, etc.)',
    category: 'image',
    showBackButton: true,
    // ControlNets are disabled for now, so the preprocessor — which only produces
    // input for a ControlNet — is hidden from the picker too.
    // hidden: true,
    ecosystemIds: [],
    isNew: true,
  },

  'img2img:avatar': {
    // Avatars depict a real person. The TOS allows generating their likeness, not posting it, and
    // results aren't fed to other workflows or used for training either.
    outputUses: [],
    label: 'Avatar',
    description: 'Turn a portrait photo into a stylized avatar',
    category: 'image',
    ecosystemIds: [],
    isNew: true,
    hideDetails: true,
    sfwOnly: true,
  },

  // ===========================================================================
  // Image Utility Workflows (Standalone, no generation)
  // ===========================================================================

  img2meta: {
    outputUses: OUTPUT_USES,
    label: 'Extract Metadata',
    description: 'Extract generation parameters from an image',
    category: 'image',
    showBackButton: true,
    ecosystemIds: [],
    noSubmit: true,
  },

  // ===========================================================================
  // Video Workflows
  // ===========================================================================

  txt2vid: {
    outputUses: OUTPUT_USES,
    label: 'Create Video',
    modeLabel: 'Text to Video',
    description: 'Generate video from text',
    category: 'video',
    ecosystemIds: TXT2VID_IDS,
    // Grok v2.0 is image-only; Vidu Q4 has no text-to-video.
    excludeModelVersionIds: [grokVersionIds['v2.0'], viduVersionIds.q4],
  },

  img2vid: {
    outputUses: OUTPUT_USES,
    label: 'Image to Video',
    description: 'Generate video from an image',
    category: 'video',
    ecosystemIds: [...TXT2VID_IDS, ...I2V_ONLY_IDS],
    excludeModelVersionIds: [grokVersionIds['v2.0']],
  },

  'img2vid:first-last': {
    outputUses: OUTPUT_USES,
    label: 'First/Last Frame',
    description: 'Generate video from start and end images',
    category: 'video',
    ecosystemIds: [
      ECO.Vidu,
      ECO.Kling,
      ECO.LTXV2,
      ECO.LTXV23,
      ECO.LTXV25,
      ECO.WanVideo27,
      ECO.WanVideo30,
      ECO.MiniMaxH3,
      ECO.Flux3Video,
      ECO.GeminiOmni,
      ECO.HappyWan,
    ],
    excludeModelVersionIds: [
      klingVersionIds.v1_6,
      klingVersionIds.v2,
      klingVersionIds.v2_5_turbo,
      // HeyGen, Vidu Q4 and Flux 3 Video v3.1 take a first frame only
      minimaxVersionIds.heygen,
      viduVersionIds.q4,
      flux3VideoVersionIds['v3.1'],
    ],
    variantOf: 'img2vid',
  },

  'img2vid:ref2vid': {
    outputUses: OUTPUT_USES,
    label: 'Reference to Video',
    description: 'Generate video using a reference image',
    category: 'video',
    ecosystemIds: [
      ECO.Vidu,
      ECO.Veo3,
      ECO.GeminiOmni,
      ECO.Kling,
      ECO.LTXV23,
      ECO.LTXV25,
      ECO.WanVideo27,
      ECO.HappyHorse,
      ECO.HappyWan,
      ECO.MiniMaxH3,
      ECO.Grok,
      ECO.Seedance,
      ECO.Flux3Video,
      ECO.MuseVideo,
    ],
    // Grok runs referenceToVideo only on v1.5, Flux 3 Video only on v3.1; Kling V4.5 Preview has
    // no reference-to-video.
    excludeModelVersionIds: [
      viduVersionIds.q3,
      klingVersionIds.v4_5_preview,
      grokVersionIds['v1.0'],
      grokVersionIds['v2.0'],
      flux3VideoVersionIds['v3.0'],
      flux3VideoVersionIds['v3.0-max'],
    ],
  },

  'img2vid:keyframes': {
    outputUses: OUTPUT_USES,
    label: 'Keyframes to Video',
    description: 'Generate video that passes through your images at chosen moments',
    category: 'video',
    ecosystemIds: [ECO.Flux3Video],
    excludeModelVersionIds: [flux3VideoVersionIds['v3.0'], flux3VideoVersionIds['v3.1']],
    isNew: true,
  },

  // ===========================================================================
  // Video Enhancement Workflows
  // ===========================================================================

  'vid2vid:upscale': {
    outputUses: OUTPUT_USES,
    label: 'Upscale',
    description: 'Increase video resolution',
    category: 'video',
    enhancement: true,
    ecosystemIds: [],
  },

  'vid2vid:interpolate': {
    outputUses: OUTPUT_USES,
    label: 'Interpolate',
    description: 'Smooth video by adding frames',
    category: 'video',
    enhancement: true,
    ecosystemIds: [],
  },

  'vid2vid:preprocess': {
    outputUses: OUTPUT_USES,
    label: 'Control Preprocessor',
    description: 'Run a ControlNet preprocessor on a video (canny, pose, depth, etc.)',
    category: 'video',
    showBackButton: true,
    ecosystemIds: [],
    isNew: true,
  },

  'vid2vid:edit': {
    outputUses: OUTPUT_USES,
    label: 'Edit Video',
    description: 'Edit a video with AI',
    category: 'video',
    ecosystemIds: [
      ECO.Grok,
      ECO.WanVideo27,
      ECO.HappyHorse,
      ECO.HappyWan,
      ECO.Kling,
      ECO.MuseVideo,
    ],
    // HappyHorse v1.1 has no videoEdit operation — v1.0 only.
    // Grok edit-video is likewise v1.0-only, and Kling edits are V4-only.
    excludeModelVersionIds: [
      happyHorseVersionIds['v1.1'],
      grokVersionIds['v1.5'],
      grokVersionIds['v2.0'],
      klingVersionIds.v1_6,
      klingVersionIds.v2,
      klingVersionIds.v2_5_turbo,
      klingVersionIds.v3,
      klingVersionIds.v4_5_preview,
    ],
  },

  'vid2vid:extend': {
    outputUses: OUTPUT_USES,
    label: 'Extend Video',
    description: 'Extend a video with new content',
    category: 'video',
    // LTXV23 stays off: its extendVideo produced poor results.
    ecosystemIds: [ECO.HappyWan, ECO.MuseVideo],
  },

  // ===========================================================================
  // Audio Workflows
  // ===========================================================================

  txt2music: {
    outputUses: OUTPUT_USES,
    label: 'Create Music',
    modeLabel: 'Text to Music',
    description: 'Generate music from text description and lyrics',
    category: 'audio',
    ecosystemIds: [ECO.AceAudio, ECO.MiniMaxMusic3, ECO.YuE2, ECO.Sonilo, ECO.SeedAudio],
    stepDisplay: 'separate',
  },

  txt2speech: {
    outputUses: OUTPUT_USES,
    label: 'Create Voice',
    modeLabel: 'Text to Speech',
    description: 'Generate speech from a voice description and the words to speak',
    category: 'audio',
    ecosystemIds: [ECO.SeedAudio],
    isNew: true,
  },

  txt2sfx: {
    outputUses: OUTPUT_USES,
    label: 'Create Sound Effect',
    modeLabel: 'Text to Sound Effect',
    description: 'Generate a sound effect from a text description',
    category: 'audio',
    ecosystemIds: [ECO.SeedAudio],
    isNew: true,
  },

  // ===========================================================================
  // 3D Model Workflows (PolyGen / Meshy via Fal)
  // ===========================================================================
  //
  // Both workflows ride the unified V2 pipeline (graph → handler → submit).
  // Field rendering lives in `GenerationForm.tsx`, gated on the PolyGen
  // ecosystem; submission/whatif go through `generateFromGraph` /
  // `whatIfFromGraph` like every other ecosystem. Feature-flagged behind
  // `model3dGenerator`.

  txt2model3d: {
    outputUses: OUTPUT_USES,
    label: 'Create 3D Model',
    modeLabel: 'Text to 3D',
    description: 'Generate a 3D model from a text prompt (Meshy or Tripo)',
    category: 'model3d',
    ecosystemIds: [ECO.PolyGen, ECO.Tripo],
    featureFlag: 'model3dGenerator',
    isNew: true,
  },

  img2model3d: {
    outputUses: OUTPUT_USES,
    // Shares the `txt2model3d` label so the in-form title row reads the
    // same "Create 3D Model" regardless of the selected mode (mirrors the
    // Image segment, where txt2img/img2img both title as "Create Image").
    label: 'Create 3D Model',
    modeLabel: 'Image to 3D',
    description: 'Generate a 3D model from a source image (Meshy, Tripo, Pixal3D, or Trellis.2)',
    category: 'model3d',
    // Image-to-3D is supported by all the 3D ecosystems; the user picks one
    // via the `BaseModelInput` "Eco" picker. Text-to-3D (txt2model3d) is
    // PolyGen and Tripo only — Pixal3D/Trellis.2 have no text-to-3D
    // operation, and neither do Meshy v7 or Tripo v2.5 (versions inside their
    // ecosystems).
    ecosystemIds: [ECO.PolyGen, ECO.Tripo, ECO.Pixal3D, ECO.Trellis2],
    featureFlag: 'model3dGenerator',
    isNew: true,
  },

  // ===========================================================================
  // Text Output Workflows (hidden from picker, triggered programmatically)
  // ===========================================================================

  'prompt:enhance': {
    outputUses: OUTPUT_USES,
    label: 'Enhance Prompt',
    description: 'Improve your prompt with AI suggestions',
    category: 'image',
    showBackButton: true,
    ecosystemIds: [],
    noSubmit: true,
    hidden: true,
    enhancement: true,
  },
};

// =============================================================================
// Bulk Workflow Limits
// =============================================================================

/** Workflows that support bulk image actions and their max image count */
export const bulkWorkflowLimits: Record<string, number> = {
  'img2img:upscale': 10,
};

// =============================================================================
// Workflow Lookup Utilities
// =============================================================================

/** Array of all workflow configs for iteration */
export const workflowConfigsArray = Object.entries(workflowConfigs)
  .filter((entry): entry is [string, WorkflowConfig] => entry[1] !== undefined)
  .map(([key, config]) => ({
    key,
    ...config,
  }));

/** Lookup map for workflows by key (aggregates alias ecosystemIds into parent) */
export const workflowConfigByKey = new Map(
  workflowConfigsArray.map((w) => {
    if (!w.aliases?.length) return [w.key, w];
    const allEcoIds = [...w.ecosystemIds, ...w.aliases.flatMap((a) => a.ecosystemIds)];
    return [w.key, { ...w, ecosystemIds: [...new Set(allEcoIds)] }];
  })
);

// =============================================================================
// Workflow Option Type (for UI consumption)
// =============================================================================

export type WorkflowOption = {
  /** Unique ID for this option (key for primary, key#alias-index for aliases) */
  id: string;
  /** The graph discriminator value (always matches a real config key) */
  graphKey: string;
  /** Display label */
  label: string;
  /** Brief description of what this workflow does */
  description?: string;
  /** Per-entry ecosystem IDs (NOT aggregated) */
  ecosystemIds: number[];
  /** Category for grouping in UI */
  category: WorkflowCategory;
  /** Input type required */
  inputType: 'text' | 'image' | 'video';
  /** If true, this workflow is ecosystem-specific */
  ecosystemSpecific?: boolean;
  /** Whether this is an enhancement workflow */
  enhancement?: boolean;
  /** If true, this workflow requires membership */
  memberOnly?: boolean;
  /** Model version IDs that should NOT see this option */
  excludeModelVersionIds?: number[];
  /** If true, render a "New" badge next to the label in the workflow picker */
  isNew?: boolean;
};

/**
 * All workflow options derived from workflow configs.
 * Aliases are expanded into separate entries with unique IDs (key#index).
 */
export const workflowOptions: WorkflowOption[] = workflowConfigsArray.flatMap((w) => {
  const primary: WorkflowOption = {
    id: w.key,
    graphKey: w.key,
    label: w.label,
    description: w.description,
    ecosystemIds: w.ecosystemIds,
    category: w.category,
    inputType: getInputTypeForWorkflow(w.key),
    ecosystemSpecific: w.ecosystemIds.length === 1,
    enhancement: w.enhancement,
    memberOnly: w.memberOnly,
    excludeModelVersionIds: w.excludeModelVersionIds,
    isNew: w.isNew,
  };

  const aliases: WorkflowOption[] = (w.aliases ?? []).map((alias, i) => ({
    id: `${w.key}#${i}`,
    graphKey: w.key,
    label: alias.label,
    description: alias.description,
    ecosystemIds: alias.ecosystemIds,
    category: w.category,
    inputType: getInputTypeForWorkflow(w.key),
    ecosystemSpecific: alias.ecosystemIds.length === 1,
    enhancement: w.enhancement,
    memberOnly: w.memberOnly,
    excludeModelVersionIds: alias.excludeModelVersionIds,
    isNew: w.isNew,
  }));

  return [primary, ...aliases];
});

/** Lookup map for workflows by ID (workflow key) */
export const workflowOptionById = new Map(workflowOptions.map((w) => [w.id, w]));

// =============================================================================
// Workflow Helper Functions
// =============================================================================

/**
 * Check if a workflow is available for an ecosystem.
 */
/** Check if a workflow key is a specific workflow or a variant of it */
export function isWorkflowOrVariant(workflow: string, base: string): boolean {
  if (workflow === base) return true;
  return workflowConfigByKey.get(workflow)?.variantOf === base;
}

export function isWorkflowAvailable(workflowId: string, ecosystemId: number): boolean {
  const config = workflowConfigByKey.get(workflowId);
  if (!config) return false;
  // Workflows with empty ecosystemIds are standalone (available to all)
  if (config.ecosystemIds.length === 0) return true;
  return config.ecosystemIds.includes(ecosystemId);
}

/**
 * Get workflows available for a specific ecosystem.
 * Uses per-entry ecosystemIds (not aggregated) so aliases filter correctly.
 * Optionally filters out options excluded for a specific model version.
 */
export function getWorkflowsForEcosystem(
  ecosystemId: number,
  modelVersionId?: number
): WorkflowOption[] {
  return workflowOptions.filter((w) => {
    if (workflowConfigByKey.get(w.graphKey)?.hidden) return false;
    if (w.ecosystemIds.length === 0) return true; // Standalone (available to all)
    if (!w.ecosystemIds.includes(ecosystemId)) return false;
    if (modelVersionId && w.excludeModelVersionIds?.includes(modelVersionId)) return false;
    return true;
  });
}

/** Workflow categories with labels */
export const workflowCategories: { category: WorkflowCategory; label: string }[] = [
  { category: 'image', label: 'Image' },
  { category: 'video', label: 'Video' },
  { category: 'audio', label: 'Audio' },
  { category: 'model3d', label: '3D Models' },
];

/**
 * Get all workflows grouped by category with compatibility info for an ecosystem.
 */
export function getWorkflowsWithCompatibility(ecosystemId: number): {
  category: WorkflowCategory;
  label: string;
  workflows: (WorkflowOption & { compatible: boolean })[];
}[] {
  return workflowCategories.map(({ category, label }) => ({
    category,
    label,
    workflows: workflowOptions
      .filter((w) => w.category === category && !workflowConfigByKey.get(w.graphKey)?.hidden)
      .map((w) => ({
        ...w,
        compatible: w.ecosystemIds.length === 0 || w.ecosystemIds.includes(ecosystemId),
      })),
  }));
}

/**
 * Get all workflows grouped by category (without compatibility info).
 */
export function getAllWorkflowsGrouped(): {
  category: WorkflowCategory;
  label: string;
  workflows: (WorkflowOption & { compatible: boolean })[];
}[] {
  return workflowCategories.map(({ category, label }) => ({
    category,
    label,
    workflows: workflowOptions
      .filter((w) => w.category === category && !workflowConfigByKey.get(w.graphKey)?.hidden)
      .map((w) => ({ ...w, compatible: true })),
  }));
}

/**
 * Drop workflow options whose backing ecosystems are all in `gatedEcosystemKeys`.
 * Standalone workflows (no ecosystem) are always kept; a workflow with at least
 * one ungated ecosystem is kept too.
 *
 * Used by `WorkflowInput` so e.g. the Audio segment disappears when the
 * AceAudio ecosystem is mod-only and the current user is not a moderator.
 */
export function filterWorkflowsByGatedEcosystems<T extends { workflows: WorkflowOption[] }>(
  grouped: T[],
  gatedEcosystemKeys: ReadonlySet<string>
): T[] {
  if (gatedEcosystemKeys.size === 0) return grouped;
  return grouped.map((group) => ({
    ...group,
    workflows: group.workflows.filter((w) => {
      if (w.ecosystemIds.length === 0) return true;
      return w.ecosystemIds.some((id) => {
        const key = ecosystemById.get(id)?.key;
        return !key || !gatedEcosystemKeys.has(key);
      });
    }),
  }));
}

/**
 * Returns the feature-flag name a workflow requires, or `undefined` when
 * the workflow is universally available. Server-side request handlers
 * (e.g. orchestrator `generateFromGraph` / `whatIfFromGraph`) MUST consult
 * this and reject submissions that lack the flag — `filterWorkflowsByFeatureFlags`
 * only hides the option in the picker UI, so a crafted request payload would
 * otherwise bypass the gate.
 */
export function getRequiredFeatureFlagForWorkflow(
  workflowId: string | undefined
): string | undefined {
  if (!workflowId) return undefined;
  return workflowConfigByKey.get(workflowId)?.featureFlag;
}

/**
 * Drop workflow options whose `featureFlag` is set to a flag that's disabled
 * for this user. Workflows without a `featureFlag` are always kept.
 *
 * Used by `WorkflowInput` to hide flag-gated workflows from the picker.
 */
export function filterWorkflowsByFeatureFlags<T extends { workflows: WorkflowOption[] }>(
  grouped: T[],
  features: Record<string, boolean | undefined>
): T[] {
  return grouped.map((group) => ({
    ...group,
    workflows: group.workflows.filter((w) => {
      const flag = workflowConfigByKey.get(w.graphKey)?.featureFlag;
      if (!flag) return true;
      return features[flag] === true;
    }),
  }));
}

/**
 * Get the first compatible ecosystem for a workflow.
 */
export function getDefaultEcosystemForWorkflow(workflowId: string): number | undefined {
  const config = workflowConfigByKey.get(workflowId);
  if (!config) return undefined;

  // Return the first ecosystem from the config, or undefined for standalone workflows
  return config.ecosystemIds[0];
}

/**
 * Get all ecosystem IDs that support a specific workflow.
 */
export function getEcosystemsForWorkflow(workflowId: string): number[] {
  const config = workflowConfigByKey.get(workflowId);
  return config?.ecosystemIds ?? [];
}

/**
 * Get the input type for a workflow, derived from the key prefix.
 * Workflow keys follow {input}2{output}:{variant} — e.g. txt2img, img2vid:ref2vid, vid2vid:upscale.
 */
export function getInputTypeForWorkflow(workflowId: string): 'text' | 'image' | 'video' {
  if (workflowId.startsWith('img2')) return 'image';
  if (workflowId.startsWith('vid2')) return 'video';
  return 'text';
}

/**
 * Get the output type from a workflow key.
 */
export function getOutputTypeForWorkflow(workflowId: string): OutputType {
  const config = workflowConfigByKey.get(workflowId);
  return config?.category ?? 'image';
}

/**
 * The output scope a workflow's ecosystem was persisted under, for reading back
 * `generation-graph.output.<scope>` from localStorage.
 *
 * Only differs from `getOutputTypeForWorkflow` for a stored workflow key that no
 * longer exists — that falls back to 'image', which would read some other
 * scope's ecosystem and read as a mismatch. Guessing from the key is right for
 * exactly that case and wrong for every known one: it misfiles audio and 3D as
 * 'image', which spuriously fires the compatibility modal on load.
 */
export function getStoredOutputScope(storedWorkflow: string): OutputType {
  if (workflowConfigByKey.has(storedWorkflow)) return getOutputTypeForWorkflow(storedWorkflow);
  return storedWorkflow.includes('2vid') ? 'video' : 'image';
}

/**
 * Check if a workflow is an enhancement workflow (e.g. upscale, remove-background).
 */
export function isEnhancementWorkflow(workflowId: string): boolean {
  return workflowConfigByKey.get(workflowId)?.enhancement === true;
}

/**
 * Whether the form should auto-navigate back to the previous workflow and
 * clear the source media after a successful submit. See
 * `WorkflowConfig.returnAfterSubmit` for the rationale.
 */
export function shouldReturnAfterSubmit(workflowId: string): boolean {
  return workflowConfigByKey.get(workflowId)?.returnAfterSubmit === true;
}

/**
 * Whether the workflow header should render a back-button.
 * See `WorkflowConfig.showBackButton` for the rationale.
 */
export function shouldShowBackButton(workflowId: string): boolean {
  return workflowConfigByKey.get(workflowId)?.showBackButton === true;
}

/**
 * Get the display label for a workflow on a specific ecosystem (alias-aware).
 * Returns the alias label when the ecosystem matches an alias entry,
 * otherwise returns the primary config label.
 * Skips aliases excluded for the given model version.
 */
export function getWorkflowLabelForEcosystem(
  graphKey: string,
  ecosystemId?: number,
  modelVersionId?: number
): string {
  if (ecosystemId !== undefined) {
    const match = workflowOptions.find(
      (o) =>
        o.graphKey === graphKey &&
        o.ecosystemIds.includes(ecosystemId) &&
        !(modelVersionId && o.excludeModelVersionIds?.includes(modelVersionId))
    );
    if (match) return match.label;
  }
  return workflowConfigByKey.get(graphKey)?.label ?? graphKey;
}

// =============================================================================
// Workflow Groups (Mode Switching)
// =============================================================================

/**
 * Workflow groups — workflows that can be toggled between via a segmented control.
 * The UI filters each group to only show workflows supported by the current ecosystem.
 * Overrides allow specific ecosystems to show a different subset of workflows.
 */
export const workflowGroups: WorkflowGroup[] = [
  { workflows: ['txt2img', 'img2img', 'img2img:edit'] },
  { workflows: ['txt2img:face-fix', 'img2img:face-fix'] },
  { workflows: ['txt2img:hires-fix', 'img2img:hires-fix'] },
  {
    workflows: ['txt2vid', 'img2vid', 'img2vid:ref2vid', 'img2vid:keyframes'],
    overrides: [{ ecosystemIds: WAN_ALL_IDS, workflows: ['txt2vid', 'img2vid'] }],
  },
  { workflows: ['vid2vid:edit', 'vid2vid:extend'] },
  // 3D Models — mirrors the Image segment's "Text to / Image to" toggle.
  { workflows: ['txt2model3d', 'img2model3d'] },
];

/**
 * Get workflow mode options for the segmented control.
 * Finds the group containing this workflow, checks for ecosystem-specific overrides,
 * then filters to ecosystem-compatible entries.
 * Returns empty array if < 2 compatible modes (no selector needed).
 */
export function getWorkflowModes(
  workflowId: string,
  ecosystemKey: string,
  modelVersionId?: number
): { label: string; value: string; description?: string }[] {
  const resolvedId = workflowConfigByKey.get(workflowId)?.variantOf ?? workflowId;
  const group = workflowGroups.find((g) => g.workflows.includes(resolvedId));
  if (!group) return [];

  const ecosystem = ecosystemByKey.get(ecosystemKey);
  if (!ecosystem) return [];

  // Check for ecosystem-specific override first
  const override = group.overrides?.find((o) => o.ecosystemIds.includes(ecosystem.id));
  const availableWorkflows = (
    override
      ? override.workflows
      : group.workflows.filter((wfId) => isWorkflowAvailable(wfId, ecosystem.id))
  ).filter((wfId) => {
    // Filter out workflows excluded for this model version
    if (!modelVersionId) return true;
    const config = workflowConfigByKey.get(wfId);
    return !config?.excludeModelVersionIds?.includes(modelVersionId);
  });

  const modes = availableWorkflows.map((wfId) => {
    const config = workflowConfigByKey.get(wfId);
    return {
      label: config?.modeLabel ?? config?.label ?? wfId,
      value: wfId,
      description: config?.description,
    };
  });

  return modes.length > 1 ? modes : [];
}

/**
 * Get the valid ecosystem for a workflow, considering the current value.
 * If the current ecosystem supports the workflow, returns it.
 * Otherwise returns the default ecosystem for that workflow.
 */
export function getValidEcosystemForWorkflow(
  workflowId: string,
  currentEcosystemKey?: string
): { id: number; key: string; displayName: string } | undefined {
  // If current value supports the workflow, use it
  if (currentEcosystemKey) {
    const ecosystem = ecosystemByKey.get(currentEcosystemKey);
    if (ecosystem && isWorkflowAvailable(workflowId, ecosystem.id)) {
      return { id: ecosystem.id, key: ecosystem.key, displayName: ecosystem.displayName };
    }
  }
  // Otherwise get the default
  const defaultEcoId = getDefaultEcosystemForWorkflow(workflowId);
  if (defaultEcoId) {
    const eco = ecosystemById.get(defaultEcoId);
    if (eco) {
      return { id: eco.id, key: eco.key, displayName: eco.displayName };
    }
  }
  return undefined;
}

// =============================================================================
// Workflow ↔ Generation Support Validation
// =============================================================================

/**
 * Dev-time validation: logs ecosystem IDs referenced in workflow configs that
 * lack generation support in basemodel.constants, and vice versa.
 */
if (process.env.NODE_ENV === 'development') {
  // Collect all non-standalone ecosystem IDs from workflow configs
  const workflowEcoIds = new Set<number>();
  for (const w of workflowConfigsArray) {
    for (const id of w.ecosystemIds) workflowEcoIds.add(id);
    if (w.aliases) {
      for (const alias of w.aliases) {
        for (const id of alias.ecosystemIds) workflowEcoIds.add(id);
      }
    }
  }

  // Check: in workflow configs but missing generation support
  const missingSupport: string[] = [];
  for (const id of workflowEcoIds) {
    const eco = ecosystemById.get(id);
    if (!eco) {
      missingSupport.push(`ID ${id} (not found in ecosystems)`);
      continue;
    }
    if (!getEcosystemSupport(eco.id, 'generation')) {
      missingSupport.push(`${eco.key} (ID ${id})`);
    }
  }

  // Check: has generation support but not in any workflow config
  const missingWorkflow: string[] = [];
  for (const [id, eco] of ecosystemById) {
    if (!getEcosystemSupport(id, 'generation')) continue;
    if (!workflowEcoIds.has(id)) {
      missingWorkflow.push(`${eco.key} (ID ${id})`);
    }
  }

  if (missingSupport.length) {
    console.warn(
      `[workflow-validation] Ecosystems in workflow configs WITHOUT generation support:\n` +
        missingSupport.map((s) => `  - ${s}`).join('\n')
    );
  }
  if (missingWorkflow.length) {
    console.warn(
      `[workflow-validation] Ecosystems with generation support NOT in any workflow config:\n` +
        missingWorkflow.map((s) => `  - ${s}`).join('\n')
    );
  }
}
