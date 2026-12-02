/**
 * useGeneratedItemWorkflows
 *
 * Hook and utilities for determining available workflow actions
 * for a generated output (image or video) and applying them
 * with compatibility checks.
 */

import { useMemo } from 'react';
import {
  catalogue,
  getSurfaceBaseModels,
  getSurfaces,
  resolveBaseModel,
} from '@civitai/shared/basemodel2';
import {
  getOutputTypeForWorkflow,
  getInputTypeForWorkflow,
  workflowConfigByKey,
  workflowOptionById,
  workflowOptions,
  type WorkflowOption,
  type WorkflowCategory,
  bulkWorkflowLimits,
} from '~/shared/generation/config/workflows';
import {
  getDefaultBaseModelForWorkflow,
  isWorkflowAvailableFor,
} from '~/shared/generation/config/workflow-availability';
import { workflowBaseModelIds } from '~/shared/generation/config/workflow-base-models';
import { getWorkflowsForMediaType, workflowHasField } from '~/shared/generation/workflow-media';
import {
  openCompatibilityConfirmModal,
  buildWorkflowPendingChange,
} from '~/components/generation_v2/CompatibilityConfirmModal';
import { generationGraphPanel, generationGraphStore } from '~/store/generation-graph.store';
import { dialogStore } from '~/components/Dialog/dialogStore';
import type { BlobData } from '~/shared/orchestrator/workflow-data';
import { sourceMetadataStore } from '~/store/source-metadata.store';
import { recordSourceRating } from '~/components/form-graph/generation/useFlux3MatureSource';
import { resolveSourceDimensions } from '~/components/generation_v2/utils/resolve-source-dimensions';
import { getImageDimensions } from '~/utils/image-utils';
import { showErrorNotification, showWarningNotification } from '~/utils/notifications';
import { isDefined } from '~/utils/type-guards';

// =============================================================================
// Types
// =============================================================================

export interface GeneratedItemWorkflowGroup {
  category: WorkflowCategory;
  label: string;
  workflows: (WorkflowOption & { compatible: boolean })[];
}

export interface UseGeneratedItemWorkflowsOptions {
  /** Output type of the generated item */
  outputType: 'image' | 'video' | 'audio' | 'model3d';
  /** The generated output's base model */
  baseModel?: string;
  /**
   * How to filter workflows:
   * - 'input' (default): workflows that accept this media type as input (for generated item actions)
   * - 'output': all workflows that produce this media type (for remix/workflow selection)
   */
  filterBy?: 'input' | 'output';
}

export interface UseGeneratedItemWorkflowsReturn {
  /** Workflow groups filtered to relevant categories with compatibility info */
  groups: GeneratedItemWorkflowGroup[];
  /** Check if a specific workflow is compatible with the output's base model */
  isCompatible: (workflowId: string) => boolean;
}

// =============================================================================
// Category Labels
// =============================================================================

const categoryLabels: Record<WorkflowCategory, string> = {
  image: 'Image',
  video: 'Video',
  audio: 'Audio',
  model3d: '3D Models',
};

/** Categories relevant per output type — which workflow categories can act on that output. */
const categoryOrderByOutputType: Record<
  'image' | 'video' | 'audio' | 'model3d',
  WorkflowCategory[]
> = {
  image: ['image', 'video', 'model3d'],
  video: ['video'],
  audio: ['audio'],
  // No workflows act on a 3D model as input today; only ordering matters here.
  model3d: ['model3d'],
};

// =============================================================================
// Hook
// =============================================================================

export function useGeneratedItemWorkflows({
  outputType,
  baseModel,
  filterBy = 'input',
}: UseGeneratedItemWorkflowsOptions): UseGeneratedItemWorkflowsReturn {
  return useMemo(() => {
    // Get workflows based on filter mode:
    // - 'input': workflows that accept this media type as input (for generated item actions)
    // - 'output': all workflows that produce this media type (for remix/workflow selection)
    const availableWorkflows =
      filterBy === 'input'
        ? getWorkflowsForMediaType(outputType)
        : workflowOptions.filter((w) => w.category === outputType);

    // Determine compatibility for each workflow
    const isCompatible = (workflowId: string): boolean => {
      // Standalone workflows (no base model requirement), and an output with no base model, are
      // compatible; so is a cross-media workflow (img2vid), where the switch is inherent.
      if (!isListed(workflowId) || !baseModel) return true;
      if (outputType !== getOutputTypeForWorkflow(workflowId)) return true;
      return isWorkflowAvailableFor(workflowId, baseModel);
    };

    // Group workflows by category
    const categoryOrder = categoryOrderByOutputType[outputType];

    const groups: GeneratedItemWorkflowGroup[] = categoryOrder
      .map((category) => ({
        category,
        label: categoryLabels[category],
        workflows: availableWorkflows
          .filter((w) => w.category === category)
          .map((w) => ({ ...w, compatible: isCompatible(w.id) })),
      }))
      .filter((g) => g.workflows.length > 0);

    return { groups, isCompatible };
  }, [outputType, baseModel, filterBy]);
}

// =============================================================================
// Apply Workflow Utilities
// =============================================================================

interface ApplyWorkflowOptions {
  workflowId: string;
  image: BlobData;
}

/** Check if workflow switches media type (e.g., img2vid) */
function isCrossMediaWorkflow(image: BlobData, workflowId: string): boolean {
  return image.mediaType !== getOutputTypeForWorkflow(workflowId);
}

/** A workflow with a base model list, not a standalone one. */
const isListed = (workflowId: string) => getDefaultBaseModelForWorkflow(workflowId) !== undefined;

/**
 * The base model a workflow applies with.
 * - Cross-media with an alias (First/Last Frame → Vidu only): the alias's first base model
 * - Cross-media with one surface offering it (ref2vid → Vidu): that surface's default
 * - Cross-media otherwise: none, so the form keeps its selection
 * - Same-media: the output's base model
 */
function getTargetBaseModel(
  workflowId: string,
  baseModel: string | undefined,
  isCrossMedia: boolean,
  aliasOptionId?: string
): string | undefined {
  if (!isCrossMedia) return baseModel;
  const aliasFirst = aliasOptionId ? workflowBaseModelIds[aliasOptionId]?.[0] : undefined;
  if (aliasFirst !== undefined) return catalogue.baseModel(aliasFirst).key;
  const surfaces = getSurfaces().filter((surface) =>
    getSurfaceBaseModels(surface.key).some((b) => isWorkflowAvailableFor(workflowId, b))
  );
  return surfaces.length === 1 ? resolveBaseModel(surfaces[0].key) : undefined;
}

function loadImageDimensions(image: BlobData) {
  return resolveSourceDimensions({
    cached: sourceMetadataStore.getMetadata(image.url),
    load: () => getImageDimensions(image.url, { loadRetries: 2 }),
  });
}

function notifyUnreadableImages(count: number) {
  showErrorNotification({
    title: count === 1 ? 'Could not load image' : `Could not load ${count} images`,
    error: new Error("We couldn't read the image size. Please try again in a moment."),
  });
}

async function resolveImageDimensions(image: BlobData) {
  const dimensions = await loadImageDimensions(image);
  if (!dimensions) notifyUnreadableImages(1);
  return dimensions;
}

/**
 * Append an image to the upscale batch.
 * Always uses 'append' runType so the form merges with existing images.
 * Stores source metadata for enhancement tracking.
 */
async function appendUpscaleImage(image: BlobData) {
  generationGraphPanel.setViewWithReturn('generate');

  // Store source metadata for enhancement tracking
  if (image.params || image.resources) {
    sourceMetadataStore.setMetadata(image.url, {
      params: image.params,
      resources: image.resources,
      ...(image.remixOfId != null ? { remixOfId: image.remixOfId } : {}),
    });
  }

  const dimensions = await resolveImageDimensions(image);
  if (!dimensions) return;
  generationGraphStore.setData({
    params: {
      workflow: 'img2img:upscale',
      images: [{ url: image.url, ...dimensions }],
    },
    resources: [],
    runType: 'append',
  });
}

/**
 * Send generated output data to the generation form for a specific workflow.
 */
async function applyWorkflowToForm({
  workflowId,
  image,
  baseModel,
  clearResources,
}: ApplyWorkflowOptions & { baseModel?: string; clearResources: boolean }) {
  dialogStore.closeById('generated-image');

  const config = workflowConfigByKey.get(workflowId);
  const isEnhancement = config?.enhancement === true;

  // For enhancement workflows, save current view so we can return to it after submit
  if (isEnhancement) {
    generationGraphPanel.setViewWithReturn('generate');
  } else {
    generationGraphPanel.setView('generate');
  }

  const inputType = getInputTypeForWorkflow(workflowId);

  const isImageType = image.mediaType === 'image';
  const acceptsImages =
    inputType === 'image' || (isImageType && workflowHasField(workflowId, 'images'));

  let images: { url: string; width: number; height: number }[] | undefined;
  if (acceptsImages) {
    const dimensions = await resolveImageDimensions(image);
    if (!dimensions) return;
    images = [{ url: image.url, ...dimensions }];
  }

  recordSourceRating(image.url, image.nsfwLevel);

  if (isEnhancement && (image.params || image.resources)) {
    // Store original generation data as source metadata
    sourceMetadataStore.setMetadata(image.url, {
      params: image.params,
      resources: image.resources,
      ...(image.remixOfId != null ? { remixOfId: image.remixOfId } : {}),
    });
  }

  generationGraphStore.setData({
    params: {
      workflow: workflowId,
      prompt: image.params?.prompt,
      negativePrompt: image.params?.negativePrompt,
      ...(images ? { images } : {}),
      ...(inputType === 'video' ? { video: image.url } : {}),
      ...(baseModel ? { baseModel } : {}),
    },
    resources: clearResources ? [] : image.resources ?? [],
    runType: 'patch',
  });
}

/**
 * Apply a workflow to the form. A compatible output is sent whole, as a replay; an incompatible
 * one opens the surface picker modal.
 */
export async function applyWorkflowWithCheck({
  workflowId: rawWorkflowId,
  image,
  compatible,
  isLightbox,
}: ApplyWorkflowOptions & { compatible: boolean; isLightbox?: boolean }) {
  const baseModel = image.baseModel;
  // Resolve alias option IDs (e.g., 'img2vid#0') to the actual graph key ('img2vid')
  const option = workflowOptionById.get(rawWorkflowId);
  const workflowId = option?.graphKey ?? rawWorkflowId;
  // An alias carries its own base model constraint (e.g., First/Last Frame → Vidu only)
  const aliasOptionId = option && option.id !== option.graphKey ? option.id : undefined;

  // Close the lightbox if we're in the lightbox context (enhancement modals stay on top)
  if (isLightbox) dialogStore.closeById('generated-image');

  const isCrossMedia = isCrossMediaWorkflow(image, workflowId);
  const config = workflowConfigByKey.get(workflowId);
  const isStandalone = !isListed(workflowId);
  const isEnhancement = config?.enhancement === true;
  const isModel3d = config?.category === 'model3d';

  // Enhancement and standalone workflows: apply directly (no base model choice needed)
  if (isEnhancement || isStandalone || isModel3d) {
    // Upscale always appends images to build a batch
    if (workflowId === 'img2img:upscale') {
      await appendUpscaleImage(image);
      return;
    }

    await applyWorkflowToForm({
      workflowId,
      image,
      baseModel: getTargetBaseModel(workflowId, baseModel, isCrossMedia, aliasOptionId),
      clearResources: isStandalone || isCrossMedia || isModel3d,
    });
    return;
  }

  // If the generated image's base model is already compatible, skip the modal
  // and treat it like a remix — send all original params/resources with the
  // workflow overridden so the form is fully populated from the generated image.
  if (compatible && baseModel) {
    dialogStore.closeById('generated-image');
    generationGraphPanel.setView('generate');

    const inputType = getInputTypeForWorkflow(workflowId);
    const isImageType = image.mediaType === 'image';
    const acceptsImages =
      inputType === 'image' || (isImageType && workflowHasField(workflowId, 'images'));

    let images: { url: string; width: number; height: number }[] | undefined;
    if (acceptsImages) {
      const dimensions = await resolveImageDimensions(image);
      if (!dimensions) return;
      images = [{ url: image.url, ...dimensions }];
    }

    // Everything the image carries EXCEPT denoise. Applying Face Fix or Hires Fix is a new
    // operation on the image, so its strength is the user's current setting, not a value copied
    // from however the source was made — and a txt2img or non-SD source has no denoise at all, so
    // copying its params would silently hand the slider the def default instead.
    const { denoise: _sourceDenoise, ...sourceParams } = image.params ?? {};
    generationGraphStore.setData({
      params: {
        ...sourceParams,
        workflow: workflowId,
        seed: undefined,
        ...(images ? { images } : {}),
        ...(inputType === 'video' ? { video: image.url } : {}),
      },
      resources: image.resources,
      runType: 'replay',
      remixOfId: image.remixOfId,
    });
    return;
  }

  // Incompatible base model: the surface picker modal
  const pendingChange = {
    ...buildWorkflowPendingChange({
      workflowId,
      currentBaseModel: baseModel ?? '',
      optionId: rawWorkflowId,
      defaultBaseModel: getDefaultBaseModelForWorkflow(workflowId),
    }),
    incompatible: !compatible,
  };

  openCompatibilityConfirmModal({
    pendingChange,
    onConfirm: (selected) => {
      const target = selected ?? pendingChange.defaultBaseModel;
      applyWorkflowToForm({
        workflowId,
        image,
        baseModel: target,
        clearResources: isCrossMedia || target !== baseModel,
      });
    },
  });
}

// =============================================================================
// Bulk Workflow Actions
// =============================================================================

/** Read existing image URLs for a workflow from localStorage (persisted graph state). */
function getExistingImageUrls(workflowId: string): Set<string> {
  try {
    const stored = localStorage.getItem(`generation-graph.workflow.${workflowId}`);
    if (stored) {
      const parsed = JSON.parse(stored);
      const images = parsed.images as Array<{ url: string }> | undefined;
      return new Set(images?.map((img) => img.url) ?? []);
    }
  } catch {
    // Invalid JSON
  }
  return new Set();
}

/**
 * Apply a workflow to multiple images at once.
 * Checks available capacity, slices to fit, stores source metadata for each,
 * and sends to the generation form. Dimensions are resolved asynchronously
 * Returns the images that were actually sent to the workflow.
 */
export async function applyBulkWorkflow(
  workflowId: string,
  images: BlobData[]
): Promise<BlobData[]> {
  const max = bulkWorkflowLimits[workflowId];
  if (!max) return [];

  // Check current capacity — deduplicate incoming against existing images
  const existingUrls = getExistingImageUrls(workflowId);
  const newImages = images.filter((img) => !existingUrls.has(img.url));
  const availableSlots = max - existingUrls.size;

  if (availableSlots <= 0 || newImages.length === 0) {
    const reason =
      availableSlots <= 0
        ? `The workflow already has ${max} images (the maximum). Clear some images or submit your current batch before adding more.`
        : 'All selected images are already in the workflow.';
    showWarningNotification({
      title: 'No images added',
      message: reason,
      autoClose: 5000,
    });
    return [];
  }

  const batch = newImages.slice(0, availableSlots);

  generationGraphPanel.setViewWithReturn('generate');

  // Store source metadata for each image
  for (const image of batch) {
    recordSourceRating(image.url, image.nsfwLevel);
    if (image.params || image.resources) {
      sourceMetadataStore.setMetadata(image.url, {
        params: image.params,
        resources: image.resources,
        ...(image.remixOfId != null ? { remixOfId: image.remixOfId } : {}),
      });
    }
  }

  const resolved = (
    await Promise.all(
      batch.map(async (blob) => {
        const dimensions = await loadImageDimensions(blob);
        return dimensions && { blob, image: { url: blob.url, ...dimensions } };
      })
    )
  ).filter(isDefined);
  const added = resolved.map((r) => r.blob);
  if (added.length < batch.length) notifyUnreadableImages(batch.length - added.length);
  if (!added.length) return [];

  generationGraphStore.setData({
    params: { workflow: workflowId, images: resolved.map((r) => r.image) },
    resources: [],
    runType: 'append',
  });

  // Notify if some images couldn't fit
  const skipped = newImages.length - batch.length;
  if (skipped > 0) {
    showWarningNotification({
      title: 'Some images were not added',
      message: `Added ${added.length} of ${newImages.length} images. The workflow is now at its maximum of ${max}. Clear some images or submit your current batch to add more.`,
      autoClose: 5000,
    });
  }

  return added;
}
