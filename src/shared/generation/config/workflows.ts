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
    // Grok v1.5 is video-only.
    excludeModelVersionIds: [grokVersionIds['v1.5']],
  },

  'txt2img:draft': {
    outputUses: OUTPUT_USES,
    label: 'Draft',
    description: 'Fast generation for quick iterations',
    category: 'image',
  },

  'txt2img:face-fix': {
    outputUses: OUTPUT_USES,
    label: 'Create + Face Fix',
    modeLabel: 'Text to Image',
    description: 'Generate with automatic face correction',
    category: 'image',
  },

  'txt2img:hires-fix': {
    outputUses: OUTPUT_USES,
    label: 'Create + Hires Fix',
    modeLabel: 'Text to Image',
    description: 'Generate with upscaling for higher detail',
    category: 'image',
  },

  img2img: {
    outputUses: OUTPUT_USES,
    label: 'Image Variations',
    description: 'Generate a variation of an existing image',
    category: 'image',
  },

  'img2img:edit': {
    outputUses: OUTPUT_USES,
    label: 'Image to Image',
    description: 'Generate or edit using reference images',
    category: 'image',
    excludeModelVersionIds: [grokVersionIds['v1.5']],
  },

  'img2img:face-fix': {
    outputUses: OUTPUT_USES,
    label: 'Image Face Fix',
    modeLabel: 'Image to Image',
    description: 'Fix faces in an existing image',
    category: 'image',
  },

  'img2img:hires-fix': {
    outputUses: OUTPUT_USES,
    label: 'Image Hires Fix',
    modeLabel: 'Image to Image',
    description: 'Hires fix from an existing image',
    category: 'image',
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
  },

  'img2img:remove-background': {
    outputUses: OUTPUT_USES,
    label: 'Remove Background',
    description: 'Remove the background from an image',
    category: 'image',
    enhancement: true,
    returnAfterSubmit: true,
    showBackButton: true,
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
    isNew: true,
  },

  'img2img:avatar': {
    // Avatars depict a real person. The TOS allows generating their likeness, not posting it, and
    // results aren't fed to other workflows or used for training either.
    outputUses: [],
    label: 'Avatar',
    description: 'Turn a portrait photo into a stylized avatar',
    category: 'image',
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
    // Grok v2.0 is image-only; Vidu Q4 has no text-to-video.
    excludeModelVersionIds: [grokVersionIds['v2.0'], viduVersionIds.q4],
  },

  img2vid: {
    outputUses: OUTPUT_USES,
    label: 'Image to Video',
    description: 'Generate video from an image',
    category: 'video',
    excludeModelVersionIds: [grokVersionIds['v2.0']],
  },

  'img2vid:first-last': {
    outputUses: OUTPUT_USES,
    label: 'First/Last Frame',
    description: 'Generate video from start and end images',
    category: 'video',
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
  },

  'vid2vid:interpolate': {
    outputUses: OUTPUT_USES,
    label: 'Interpolate',
    description: 'Smooth video by adding frames',
    category: 'video',
    enhancement: true,
  },

  'vid2vid:preprocess': {
    outputUses: OUTPUT_USES,
    label: 'Control Preprocessor',
    description: 'Run a ControlNet preprocessor on a video (canny, pose, depth, etc.)',
    category: 'video',
    showBackButton: true,
    isNew: true,
  },

  'vid2vid:edit': {
    outputUses: OUTPUT_USES,
    label: 'Edit Video',
    description: 'Edit a video with AI',
    category: 'video',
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
    stepDisplay: 'separate',
  },

  txt2speech: {
    outputUses: OUTPUT_USES,
    label: 'Create Voice',
    modeLabel: 'Text to Speech',
    description: 'Generate speech from a voice description and the words to speak',
    category: 'audio',
    isNew: true,
  },

  txt2sfx: {
    outputUses: OUTPUT_USES,
    label: 'Create Sound Effect',
    modeLabel: 'Text to Sound Effect',
    description: 'Generate a sound effect from a text description',
    category: 'audio',
    isNew: true,
  },

  // ===========================================================================
  // 3D Model Workflows (PolyGen / Meshy via Fal)
  // ===========================================================================
  //
  // Both workflows ride the unified V2 pipeline (graph → handler → submit).
  // Field rendering lives in `GenerationForm.tsx`, gated on the PolyGen
  // base model; submission/whatif go through `generateFromGraph` /
  // `whatIfFromGraph` like every other base model. Feature-flagged behind
  // `model3dGenerator`.

  txt2model3d: {
    outputUses: OUTPUT_USES,
    label: 'Create 3D Model',
    modeLabel: 'Text to 3D',
    description: 'Generate a 3D model from a text prompt (Meshy or Tripo)',
    category: 'model3d',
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

/** Lookup map for workflows by key */
export const workflowConfigByKey = new Map(workflowConfigsArray.map((w) => [w.key, w]));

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
  /** Category for grouping in UI */
  category: WorkflowCategory;
  /** Input type required */
  inputType: 'text' | 'image' | 'video';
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
    category: w.category,
    inputType: getInputTypeForWorkflow(w.key),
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
    category: w.category,
    inputType: getInputTypeForWorkflow(w.key),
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

/** Check if a workflow key is a specific workflow or a variant of it */
export function isWorkflowOrVariant(workflow: string, base: string): boolean {
  if (workflow === base) return true;
  return workflowConfigByKey.get(workflow)?.variantOf === base;
}

/** Workflow categories with labels */
export const workflowCategories: { category: WorkflowCategory; label: string }[] = [
  { category: 'image', label: 'Image' },
  { category: 'video', label: 'Video' },
  { category: 'audio', label: 'Audio' },
  { category: 'model3d', label: '3D Models' },
];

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

// =============================================================================
// Workflow Groups (Mode Switching)
// =============================================================================

/**
 * Workflow groups — workflows that can be toggled between via a segmented control.
 * The UI filters each group to the workflows the current base model offers.
 */
export const workflowGroups: WorkflowGroup[] = [
  { workflows: ['txt2img', 'img2img', 'img2img:edit'] },
  { workflows: ['txt2img:face-fix', 'img2img:face-fix'] },
  { workflows: ['txt2img:hires-fix', 'img2img:hires-fix'] },
  {
    workflows: ['txt2vid', 'img2vid', 'img2vid:ref2vid', 'img2vid:keyframes'],
  },
  { workflows: ['vid2vid:edit', 'vid2vid:extend'] },
  // 3D Models — mirrors the Image segment's "Text to / Image to" toggle.
  { workflows: ['txt2model3d', 'img2model3d'] },
];
