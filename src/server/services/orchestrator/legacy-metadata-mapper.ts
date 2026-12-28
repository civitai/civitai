/**
 * Legacy Metadata Mapper
 *
 * Converts historic orchestration metadata (pre-generation-graph) to the new
 * generation-graph input format.
 *
 * Historic format:
 *   step.metadata.resources: { id, strength, epochNumber?, air? }[]
 *   step.metadata.params: TextToImageParams (prompt, negativePrompt, cfgScale, etc.)
 *
 * New format:
 *   step.metadata.input: GenerationData
 *     - model: ResourceData (checkpoint)
 *     - resources: ResourceData[] (LoRAs, etc.)
 *     - vae: ResourceData (optional)
 *     - workflow, baseModel, prompt, seed, steps, cfgScale, sampler, etc.
 *
 * See docs/features/legacy-metadata-mapping.md for mapping details and known gaps.
 */

import type { WorkflowStep } from '@civitai/orchestration-client';
import type { GenerationResource } from '~/shared/types/generation.types';
import type { GeneratedImageStepMetadata } from '~/server/schema/orchestrator/textToImage.schema';
import type { ResourceData } from '~/shared/generation/values';
import { splitResourcesByType } from '~/shared/utils/resource.utils';
import { parseAIRSafe } from '~/shared/utils/air';
import type { LooseGenerationData } from './form-graph/types';
import { logToAxiom } from '~/server/logging/client';
import { logHostOf } from '~/server/services/orchestrator/trusted-blob-url';
import {
  getGenerationDisplayKeys as getSharedGenerationDisplayKeys,
  mapDataToGraphInput as mapSharedDataToGraphInput,
  type DisplayResource,
  type DroppedMediaHost,
  type MapDataToGraphInputOptions,
} from '~/shared/generation/display-keys';
import { removeEmpty } from '~/utils/object-helpers';

// The meta → graph-input mapping and the display keys live in `~/shared/generation/display-keys` so
// the client can run them too. Re-exported here, with the server's logging attached, so callers of
// this module are unchanged.
export { inferBaseModel, resolveWorkflow } from '~/shared/generation/display-keys';

/** Logs a meta media URL the host gate dropped (host only — stored URLs may carry signatures). */
function logDroppedMediaHost({ key, url }: DroppedMediaHost) {
  logToAxiom({
    name: 'generation-meta-url-host-dropped',
    type: 'warning',
    details: { key, host: logHostOf(url as string) },
  });
}

/** `mapDataToGraphInput` from `~/shared/generation/display-keys`, logging dropped media hosts. */
export function mapDataToGraphInput(
  params: Record<string, unknown>,
  enrichedResources: GenerationResource[],
  options?: Pick<MapDataToGraphInputOptions, 'stepType'>
): Record<string, unknown> {
  return mapSharedDataToGraphInput(params, enrichedResources, {
    ...options,
    onDroppedMediaHost: logDroppedMediaHost,
  });
}

/** `getGenerationDisplayKeys` from `~/shared/generation/display-keys`, logging dropped media hosts. */
export function getGenerationDisplayKeys(
  meta: Record<string, unknown>,
  resources: DisplayResource[]
): string[] | null {
  return getSharedGenerationDisplayKeys(meta, resources, {
    onDroppedMediaHost: logDroppedMediaHost,
  });
}

// =============================================================================
// Workflow Mapping
// =============================================================================

/**
 * Reverse of COMFY_KEY_TO_WORKFLOW (`~/shared/generation/display-keys`): maps graph workflow
 * keys back to legacy comfy keys.
 * Used by mapGraphToLegacyParams to restore the hyphenated format the legacy form expects.
 */
const WORKFLOW_TO_COMFY_KEY: Record<string, string> = {
  'txt2img:face-fix': 'txt2img-facefix',
  'txt2img:hires-fix': 'txt2img-hires',
  'img2img:face-fix': 'img2img-facefix',
  'img2img:hires-fix': 'img2img-hires',
  'img2img:upscale': 'img2img-upscale',
  'img2img:remove-background': 'img2img-background-removal',
  'img2img:edit': 'img2img',
};

/**
 * Maps new fluxMode string values to legacy AIR strings.
 * The legacy form uses AIR strings for fluxMode, while the new graph uses simple mode names.
 */
const FLUX_MODE_TO_AIR: Record<string, string> = {
  draft: 'urn:air:flux1:checkpoint:civitai:618692@699279',
  standard: 'urn:air:flux1:checkpoint:civitai:618692@691639',
  pro: 'urn:air:flux1:checkpoint:civitai:618692@922358',
  krea: 'urn:air:flux1:checkpoint:civitai:618692@2068000',
  ultra: 'urn:air:flux1:checkpoint:civitai:618692@1088507',
};

/**
 * Maps Flux Ultra aspect ratio values to legacy index format.
 * The legacy form uses an index string ("0", "1", etc.) while the new graph uses ratio strings.
 */
const FLUX_ULTRA_ASPECT_RATIO_TO_INDEX: Record<string, string> = {
  '21:9': '0',
  '16:9': '1',
  '4:3': '2',
  '1:1': '3',
  '3:4': '4',
  '9:16': '5',
  '9:21': '6',
};

/**
 * Builds a ResourceData for the model from a fluxMode AIR string.
 * Used when no checkpoint was found in the enriched resources.
 */
function modelFromFluxModeAir(air: string): ResourceData | undefined {
  const parsed = parseAIRSafe(air);
  if (!parsed) return undefined;
  // Legacy mapper - include extra fields for downstream processing
  return {
    id: parsed.version,
  } as ResourceData;
}

// Re-export shared engine utilities for backwards compatibility
export { getEngineFromEcosystem } from '~/shared/utils/engine.utils';
import { getEngineFromEcosystem } from '~/shared/utils/engine.utils';

// Re-export splitResourcesByType for backward compatibility
export { splitResourcesByType } from '~/shared/utils/resource.utils';

/**
 * Converts a GenerationResource to the ResourceData shape used by generation-graph.
 * Merges strength from the legacy resource entry if available.
 * Preserves epochDetails if present on the enriched resource.
 */
function toResourceData(
  enriched: GenerationResource,
  legacyStrength?: number | null
): ResourceData {
  const epochNumber = enriched.epochDetails?.epochNumber ?? enriched.epochNumber;
  // Return minimal ResourceData - extra fields from enriched are used via enrichedResources
  return {
    id: enriched.id,
    baseModel: enriched.baseModel,
    model: { type: enriched.model.type },
    strength: legacyStrength ?? enriched.settings.strength.default,
    epochDetails: epochNumber != null ? { epochNumber } : undefined,
  };
}

/**
 * Splits resources and converts to ResourceData with legacy strength merging.
 * Used only by mapLegacyMetadata for orchestration step metadata.
 */
function splitResourcesForLegacy(
  enrichedResources: GenerationResource[],
  legacyResources: { id: number; strength?: number | null }[]
) {
  const split = splitResourcesByType(enrichedResources);
  const findLegacy = (id: number) => legacyResources.find((lr) => lr.id === id);

  return {
    model: split.model
      ? toResourceData(split.model, findLegacy(split.model.id)?.strength)
      : undefined,
    upscaler: split.upscaler
      ? toResourceData(split.upscaler, findLegacy(split.upscaler.id)?.strength)
      : undefined,
    resources: split.resources.map((r) => toResourceData(r, findLegacy(r.id)?.strength)),
    vae: split.vae ? toResourceData(split.vae, findLegacy(split.vae.id)?.strength) : undefined,
  };
}

/**
 * Maps legacy step metadata to the new generation-graph input format.
 * Thin wrapper around mapDataToGraphInput that also handles resource splitting
 * with legacy strength merging and fluxMode model fallback.
 *
 * Handles backwards compatibility by mapping old 'baseModel' field to new 'ecosystem' field.
 *
 * @param step - The workflow step containing legacy metadata
 * @param enrichedResources - Full resource data looked up from the database
 * @returns Partial generation-graph input compatible with the new metadata.input format,
 *          or undefined if the step already uses the new format
 */
export function mapLegacyMetadata(
  step: WorkflowStep,
  enrichedResources: GenerationResource[]
): Partial<LooseGenerationData> | undefined {
  const metadata = (step.metadata ?? {}) as Record<string, unknown>;

  const legacyMetadata = metadata as GeneratedImageStepMetadata;
  const params = legacyMetadata.params;
  const legacyResources = legacyMetadata.resources ?? [];

  // Core param mapping (shared with getMediaGenerationData)
  const graphInput = mapDataToGraphInput(params ?? {}, enrichedResources, {
    stepType: step.$type,
  });

  // Resource splitting with legacy strength merging
  const split = splitResourcesForLegacy(enrichedResources, legacyResources);
  let { model } = split;
  const { upscaler, resources, vae } = split;

  // If no checkpoint found from resources, try to infer model from fluxMode AIR
  if (!model && params?.fluxMode) {
    model = modelFromFluxModeAir(params.fluxMode);
  }

  // Cast needed: the return is a loose superset of fields from the discriminated union,
  // which doesn't match any single branch of Partial<LooseGenerationData> exactly.
  return {
    ...graphInput,
    model,
    upscaler,
    resources,
    vae,
  } as Partial<LooseGenerationData>;
}

/**
 * Gets the generation input from a workflow step, handling both legacy and new formats.
 * Returns the input from metadata.input if present (new format), or maps from
 * legacy metadata.resources + metadata.params.
 *
 * @param step - The workflow step
 * @param enrichedResources - Full resource data (needed for legacy mapping)
 * @returns The generation input in the new format
 */
export function getGenerationInput(
  step: WorkflowStep,
  enrichedResources: GenerationResource[]
): Record<string, unknown> {
  const metadata = (step.metadata ?? {}) as Record<string, unknown>;

  // New format: metadata.input contains the full generation-graph output
  if (
    metadata.input &&
    typeof metadata.input === 'object' &&
    'workflow' in (metadata.input as object)
  ) {
    return metadata.input as Record<string, unknown>;
  }

  // Legacy format: map from resources + params
  return mapLegacyMetadata(step, enrichedResources) ?? {};
}

// =============================================================================
// Reverse Mapping: Graph → Legacy Format
// =============================================================================

/**
 * Maps generation-graph output to the legacy v1 form format.
 * This is the inverse of mapDataToGraphInput.
 *
 * Transforms:
 * - ecosystem → baseModel (for legacy compatibility)
 * - aspectRatio: { value, width, height } → string value
 * - images → sourceImage (first image)
 * - transparent → openAITransparentBackground
 * - quality → openAIQuality
 *
 * Resources should be handled separately using splitResourcesByType.
 *
 * @param graphOutput - The generation-graph output (without model/resources/vae)
 * @returns Params in legacy format for v1 form
 */
export function mapGraphToLegacyParams(
  graphOutput: Record<string, unknown>
): Record<string, unknown> {
  const {
    // Transform these fields
    ecosystem,
    aspectRatio,
    images,
    transparent,
    quality,
    fluxMode,
    workflow,
    // The generation graph uses 'wanVersion'; the legacy form uses 'version'
    wanVersion,
    // Extract draft so the explicit return value doesn't shadow it from ...rest
    draft: graphDraft,
    // Pass through everything else
    ...rest
  } = graphOutput;

  // Decompose graph workflow keys into legacy format.
  // Graph uses colon-separated variants (txt2img:face-fix), legacy uses hyphens (txt2img-facefix).
  // mapDataToGraphInput strips 'process' (consumed to compute 'workflow'),
  // but legacy video forms (e.g. Wan, Vidu) need 'process' to distinguish txt2vid/img2vid.
  let legacyWorkflow = workflow;
  let process: string | undefined;
  let draft: boolean | undefined;
  if (typeof workflow === 'string') {
    // Map graph workflow keys back to comfy-format keys (colon → hyphen variants)
    if (workflow in WORKFLOW_TO_COMFY_KEY) {
      legacyWorkflow = WORKFLOW_TO_COMFY_KEY[workflow];
    }

    // Preserve draft from graph output (e.g. Wan's draft node) when not set by workflow
    if (graphDraft && draft == null) {
      draft = !!graphDraft;
    }

    // Restore process for video workflows.
    // ref2vid is a distinct process in the Vidu legacy form, not a variant of img2vid.
    const [base, variant] = workflow.split(':');
    if (['txt2vid', 'img2vid', 'vid2vid'].includes(base)) {
      process = variant === 'ref2vid' ? 'ref2vid' : base;
    }
  }

  // Restore 'engine' from ecosystem for video workflows.
  // mapDataToGraphInput strips 'engine', but legacy video schemas need it.
  const engine = typeof ecosystem === 'string' ? getEngineFromEcosystem(ecosystem) : undefined;

  // Map wanVersion → version for legacy Wan form compatibility.
  // The generation graph stores 'wanVersion', but the legacy form expects 'version'.
  const version = wanVersion ?? rest.version;
  if (wanVersion) delete rest.version; // avoid both fields

  // Convert aspectRatio object to string
  let aspectRatioValue: string | undefined;
  let width: number | undefined;
  let height: number | undefined;
  if (aspectRatio && typeof aspectRatio === 'object') {
    const ar = aspectRatio as { value?: string; width?: number; height?: number };
    aspectRatioValue = ar.value;
    width = ar.width;
    height = ar.height;
  } else if (typeof aspectRatio === 'string') {
    aspectRatioValue = aspectRatio;
  }

  // Convert images array to sourceImage for v1 image form (uses single sourceImage).
  // Also pass images array through for video forms which use it directly.
  let sourceImage: { url: string; width: number; height: number } | undefined;
  if (Array.isArray(images) && images.length > 0) {
    const firstImage = images[0] as { url?: string; width?: number; height?: number };
    if (firstImage.url) {
      sourceImage = {
        url: firstImage.url,
        width: firstImage.width ?? 512,
        height: firstImage.height ?? 512,
      };
    }
  }

  // Convert fluxMode from simple string to legacy AIR format
  // New format: 'draft', 'standard', 'pro', 'krea', 'ultra'
  // Legacy format: 'urn:air:flux1:checkpoint:civitai:618692@699279', etc.
  let legacyFluxMode: string | undefined;
  if (typeof fluxMode === 'string') {
    legacyFluxMode = FLUX_MODE_TO_AIR[fluxMode] ?? fluxMode;
  }

  // For Flux Ultra, convert aspectRatio value to legacy index format
  // New format: '21:9', '16:9', etc.
  // Legacy format: '0', '1', '2', etc. (index into fluxUltraAspectRatios array)
  let fluxUltraAspectRatio: string | undefined;
  if (fluxMode === 'ultra' && aspectRatioValue) {
    fluxUltraAspectRatio = FLUX_ULTRA_ASPECT_RATIO_TO_INDEX[aspectRatioValue];
  }

  return removeEmpty({
    ...rest,
    baseModel: ecosystem, // Map back to legacy field name
    workflow: legacyWorkflow,
    process,
    engine,
    version,
    draft,
    aspectRatio: aspectRatioValue,
    fluxUltraAspectRatio,
    width,
    height,
    sourceImage,
    images: Array.isArray(images) ? images : undefined, // Pass through for video forms
    fluxMode: legacyFluxMode,
    // Map back to legacy field names
    ...(transparent != null && { openAITransparentBackground: transparent }),
    ...(quality != null && { openAIQuality: quality }),
  });
}
