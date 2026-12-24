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
import { DRAFT_WORKFLOW } from '~/shared/constants/generation.constants';
import { splitResourcesByType } from '~/shared/utils/resource.utils';
import { parseAIRSafe } from '~/shared/utils/air';
import type { LooseGenerationData } from './form-graph/types';
import { generationHub } from '~/shared/form-graph/generation/hub.graph';
import { reconcileSelectors } from '~/shared/form-graph/generation/reconcile';
import { normalizeSelection, withLegacyEcosystem } from '~/shared/form-graph/generation/base-model';
import type { GenerationCtx } from '~/shared/generation/context';
import { isMediaHost } from '~/shared/utils/media-host';
import { logToAxiom } from '~/server/logging/client';
import { logHostOf } from '~/server/services/orchestrator/trusted-blob-url';
import { env as clientEnv } from '~/env/client';
import {
  isEnhancementWorkflow,
  getOutputTypeForWorkflow,
  workflowConfigByKey,
} from '~/shared/generation/config/workflows';
import {
  getWorkflowsFor,
  isWorkflowAvailableFor,
} from '~/shared/generation/config/workflow-availability';
import {
  getBaseModelFromResources,
  getBaseModelMediaType,
  resolveBaseModel,
} from '@civitai/shared/basemodel2';
import { removeEmpty } from '~/utils/object-helpers';

// =============================================================================
// Workflow Mapping
// =============================================================================

/**
 * Maps old comfy workflow keys to generation-graph workflow keys.
 * Old comfy keys use hyphens, graph keys use colons as variant separators.
 */
const COMFY_KEY_TO_WORKFLOW: Record<string, string> = {
  txt2img: 'txt2img',
  img2img: 'img2img',
  'txt2img-facefix': 'txt2img:face-fix',
  'txt2img-hires': 'txt2img:hires-fix',
  'img2img-facefix': 'img2img:face-fix',
  'img2img-hires': 'img2img:hires-fix',
  'img2img-upscale': 'img2img:upscale',
  'img2img-background-removal': 'img2img:remove-background',
};

/**
 * Reverse of COMFY_KEY_TO_WORKFLOW: maps graph workflow keys back to legacy comfy keys.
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
 * Flux Ultra aspect ratio dimensions.
 * Used to resolve fluxUltraAspectRatio string → { value, width, height }.
 */
const FLUX_ULTRA_ASPECT_RATIOS: Record<string, { width: number; height: number }> = {
  '21:9': { width: 3136, height: 1344 },
  '16:9': { width: 2752, height: 1536 },
  '4:3': { width: 2368, height: 1792 },
  '1:1': { width: 2048, height: 2048 },
  '3:4': { width: 1792, height: 2368 },
  '9:16': { width: 1536, height: 2752 },
  '9:21': { width: 1344, height: 3136 },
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
import { ENGINE_TO_ECOSYSTEM, getEngineFromEcosystem } from '~/shared/utils/engine.utils';

// Alias for backwards compatibility with existing code
const ENGINE_TO_BASE_MODEL = ENGINE_TO_ECOSYSTEM;

/** `value` is a base model or an older ecosystem key. */
function offersWorkflow(value: string, workflowKey: string): boolean {
  const baseModel = resolveBaseModel(value);
  return !!baseModel && isWorkflowAvailableFor(workflowKey, baseModel);
}

/**
 * Refines an img2img process into the correct workflow variant.
 *
 * - No inferable baseModel → `img2img:upscale` (likely standalone upscale)
 * - Ecosystem supports `img2img` → `img2img` (SD family)
 * - Ecosystem supports `img2img:edit` → `img2img:edit` (Flux Kontext, Qwen, etc.)
 * - Fallback → `img2img`
 */
function resolveImg2ImgWorkflow(baseModel: string | undefined): string {
  if (!baseModel) return 'img2img:upscale';
  if (offersWorkflow(baseModel, 'img2img')) return 'img2img';
  if (offersWorkflow(baseModel, 'img2img:edit')) return 'img2img:edit';
  return 'img2img';
}

/**
 * Refines an img2vid process into the correct workflow variant.
 * Derives supported ecosystems from workflowConfigs rather than hardcoded sets.
 *
 * - Ecosystem in `img2vid:ref2vid` config + 3+ images → `img2vid:ref2vid`
 * - Other → `img2vid`
 */
function resolveImg2VidWorkflow(baseModel: string | undefined, imageCount: number): string {
  if (baseModel) {
    if (imageCount >= 3 && offersWorkflow(baseModel, 'img2vid:ref2vid')) {
      return 'img2vid:ref2vid';
    }
  }
  return 'img2vid';
}

// =============================================================================
// Ecosystem Compatibility
// =============================================================================

/**
 * Ensures a resolved workflow is compatible with the given ecosystem.
 * When the workflow's category (image/video) doesn't match what the ecosystem
 * supports, crosses over to the equivalent workflow in the other category.
 *
 * e.g. img2img + Kling → img2vid, txt2img + Kling → txt2vid
 */
function ensureEcosystemCompatible(
  workflow: string,
  baseModel: string | undefined,
  imageCount: number
): string {
  if (!baseModel || offersWorkflow(baseModel, workflow)) return workflow;
  if (isEnhancementWorkflow(workflow)) return workflow;

  // Try the base workflow (strip variant) before crossing categories.
  // e.g. txt2img:hires-fix → txt2img when the ecosystem has no hires-fix
  const [base] = workflow.split(':');
  if (base !== workflow && offersWorkflow(baseModel, base)) {
    return base;
  }

  const category = getOutputTypeForWorkflow(workflow);
  const hasImages = imageCount > 0;

  // Cross to the other category
  const fallbacks =
    category === 'image'
      ? hasImages
        ? ['img2vid', 'txt2vid']
        : ['txt2vid']
      : hasImages
      ? ['img2img', 'txt2img']
      : ['txt2img'];

  for (const fallback of fallbacks) {
    if (offersWorkflow(baseModel, fallback)) {
      if (fallback === 'img2vid') return resolveImg2VidWorkflow(baseModel, imageCount);
      return fallback;
    }
  }

  return workflow;
}

// =============================================================================
// Workflow Resolution
// =============================================================================

/**
 * Determines the workflow key from legacy params, step type, and ecosystem context.
 * Resolves from params first, then validates against the ecosystem via
 * ensureEcosystemCompatible.
 *
 * Priority:
 * 1. Comfy workflow key from params.workflow (if $type is 'comfy')
 * 2. Draft detection from params.draft
 * 3. params.workflow if already in new format (contains variant separator)
 * 4. params.process refined by ecosystem context
 * 5. Source image detection → img2img
 * 6. Engine detection → video workflow
 * 7. Fallback → txt2img
 *
 * After resolution, ensureEcosystemCompatible corrects any mismatch
 * (e.g. img2img + Kling ecosystem → img2vid).
 */
export function resolveWorkflow(
  stepType: string | undefined,
  params: GeneratedImageStepMetadata['params'],
  baseModel: string | undefined,
  imageCount: number
): string {
  const resolved = resolveWorkflowFromParams(stepType, params, baseModel, imageCount);
  return ensureEcosystemCompatible(resolved, baseModel, imageCount);
}

/**
 * Raw workflow resolution from params — no ecosystem validation.
 */
function resolveWorkflowFromParams(
  stepType: string | undefined,
  params: GeneratedImageStepMetadata['params'],
  baseModel: string | undefined,
  imageCount: number
): string {
  if (!params) return 'txt2img';

  // 1. For comfy steps, try to map the workflow key directly
  if (stepType === 'comfy' && params.workflow) {
    const mapped = COMFY_KEY_TO_WORKFLOW[params.workflow];
    if (mapped) return mapped;
  }

  // 2. If workflow already uses new format (image:*/video:*), migrate to old format
  // TODO - remove this after 1 month
  if (params.workflow?.startsWith('image:') || params.workflow?.startsWith('video:')) {
    const NEW_TO_OLD: Record<string, string> = {
      'image:create': 'txt2img',
      'image:edit': 'img2img:edit',
      'image:draft': 'txt2img:draft',
      'image:face-fix': 'txt2img:face-fix',
      'image:hires-fix': 'txt2img:hires-fix',
      'image:upscale': 'img2img:upscale',
      'image:remove-background': 'img2img:remove-background',
      'video:create': 'txt2vid',
      'video:animate': 'txt2vid',
      'video:first-last-frame': 'img2vid',
      'video:ref2vid': 'img2vid:ref2vid',
      'video:upscale': 'vid2vid:upscale',
      'video:interpolate': 'vid2vid:interpolate',
    };
    return NEW_TO_OLD[params.workflow] ?? 'txt2img';
  }

  // 3. Determine base process and refine
  const process = params.process ?? params.workflow;
  if (process) {
    switch (process) {
      case 'img2img':
        return resolveImg2ImgWorkflow(baseModel);
      case 'img2vid':
      case 'img2vid:first-last-frame': // Legacy key, now just img2vid
        return resolveImg2VidWorkflow(baseModel, imageCount);
      case 'ref2vid':
        return 'img2vid:ref2vid';
      case 'txt2img':
        return 'txt2img';
      case 'txt2vid':
        return 'txt2vid';
      default: {
        // Map comfy-format keys (e.g. img2img-hires) to graph keys (img2img:hires-fix).
        // Step 1 only handles stepType === 'comfy' (legacy metadata); the legacy form
        // passes stepType as the workflow definition type ('txt2img'/'img2img'), so
        // comfy keys that reach here need mapping too.
        const mapped = COMFY_KEY_TO_WORKFLOW[process];
        return mapped ?? process;
      }
    }
  }

  // 4. Infer from source images
  if (params.sourceImage || params.images) {
    return resolveImg2ImgWorkflow(baseModel);
  }

  // 5. Detect video workflow from engine parameter
  if (params.engine && ENGINE_TO_BASE_MODEL[params.engine]) {
    if (imageCount > 0) {
      return resolveImg2VidWorkflow(baseModel, imageCount);
    }
    return 'txt2vid';
  }

  // 6. Fallback — pick the first non-enhancement, non-utility workflow that
  // matches the baseModel's media type AND is supported by the ecosystem.
  // More future-proof than hardcoding 'txt2music' for audio: new audio
  // ecosystems may have different primary workflows, so we let the workflow
  // config drive the choice.
  const resolved = resolveBaseModel(baseModel);
  if (resolved) {
    const mediaType = getBaseModelMediaType(resolved);
    if (mediaType && resolved !== 'Other') {
      const found = getWorkflowsFor(resolved).find((w) => {
        const wConfig = workflowConfigByKey.get(w.graphKey);
        return wConfig?.category === mediaType && !wConfig.enhancement && !wConfig.noSubmit;
      });
      if (found) return found.graphKey;
    }
  }
  return 'txt2img';
}

// =============================================================================
// BaseModel Inference
// =============================================================================

/**
 * Infers the selection when params name none.
 *
 * Priority:
 * 1. A base model key in params.baseModel, else params.ecosystem or a legacy params.baseModel.
 *    Params written since the base model selection carry both, and the ecosystem key is the
 *    previous release's, which several base models share.
 * 2. params.engine → ENGINE_TO_BASE_MODEL lookup
 * 3. Enriched resources → getBaseModelFromResources (the checkpoint's base model, else the add-ons')
 */
export function inferBaseModel(
  params: GeneratedImageStepMetadata['params'],
  enrichedResources: GenerationResource[]
): string | undefined {
  const selected = params
    ? normalizeSelection(params as Record<string, unknown>).baseModel
    : undefined;
  if (selected) return selected;
  if ((params as any)?.ecosystem) return (params as any).ecosystem;
  if (params?.baseModel) return params.baseModel;

  // 2. From engine (video workflows)
  if (params?.engine) {
    const fromEngine = ENGINE_TO_BASE_MODEL[params.engine];
    if (fromEngine) return fromEngine;
  }

  // 3. From enriched resources (infer from checkpoint/resource baseModel)
  if (enrichedResources.length > 0) {
    return getBaseModelFromResources(
      enrichedResources.map((r) => ({ modelType: r.model.type, baseModel: r.baseModel }))
    );
  }

  return undefined;
}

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

// =============================================================================
// Transformation Mapping
// =============================================================================

/**
 * Maps legacy transformation objects that use 'type' to the new format using 'workflow'.
 * Handles backward compatibility for existing metadata.
 */
function mapTransformations(
  transformations?: Array<Record<string, unknown>>
): Array<Record<string, unknown>> | undefined {
  if (!transformations || !Array.isArray(transformations)) return undefined;

  return transformations.map((t) => {
    // If already has 'workflow', pass through
    if ('workflow' in t && t.workflow) return t;

    // Map legacy 'type' to 'workflow'
    if ('type' in t && t.type) {
      const { type, ...params } = t;
      return { workflow: type, params };
    }

    return t;
  });
}

// =============================================================================
// Public API
// =============================================================================

/**
 * Maps raw generation params + enriched resources into graph-compatible input.
 *
 * Passes through all params by default, only transforming fields that need it:
 * - Computes `workflow` (from stepType + params + ecosystem)
 * - Computes `ecosystem` (from params + resources) - maps legacy 'baseModel' to 'ecosystem'
 * - Computes `aspectRatio` (from width/height into { value, width, height })
 * - Computes `images` (from sourceImage/images array)
 * - Maps legacy names (`openAITransparentBackground` → `transparent`, `openAIQuality` → `quality`)
 * - Strips consumed/internal fields (width, height, sourceImage, process, engine, fluxMode, etc.)
 *
 * Engine-specific params (duration, enablePromptEnhancer, style, resolution, etc.)
 * flow through automatically without needing explicit handling.
 *
 * Does NOT split resources — callers handle that since different contexts need
 * different strategies (legacy strength merging vs passthrough).
 */
export function mapDataToGraphInput(
  params: Record<string, unknown>,
  enrichedResources: GenerationResource[],
  options?: { stepType?: string }
): Record<string, unknown> {
  // Cast for typed field access (both ImageMetaProps and TextToImageParams
  // are Record<string, unknown> supersets with overlapping fields)
  const p = params as GeneratedImageStepMetadata['params'];

  // Infer ecosystem first — needed for workflow resolution
  const ecosystem = inferBaseModel(p, enrichedResources);

  // Count images from params
  const imageCount = p?.images?.length ?? (p?.sourceImage ? 1 : 0);

  // The previous release reads the selection from `ecosystem`, as a key.
  const baseModel = resolveBaseModel(ecosystem);
  const selection = baseModel ? withLegacyEcosystem({ baseModel }) : { ecosystem };

  // Resolve workflow from step type + params + ecosystem context
  const workflow = resolveWorkflow(options?.stepType, p, ecosystem, imageCount);

  // Build aspect ratio from width/height in graph format { value, width, height }
  let aspectRatio: { value: string; width: number; height: number } | string | undefined;

  // Flux Ultra uses its own aspect ratio set
  if (p?.fluxUltraAspectRatio) {
    const dims = FLUX_ULTRA_ASPECT_RATIOS[p.fluxUltraAspectRatio];
    if (dims) {
      aspectRatio = { value: p.fluxUltraAspectRatio, ...dims };
    }
  }

  // Meta written by the current generator stores the graph's own `{ value, width, height }` here,
  // often with no top-level width/height (the metadata-read path then passes 0 for them).
  const storedRatio = p?.aspectRatio as unknown;
  const graphRatio =
    storedRatio && typeof storedRatio === 'object'
      ? (storedRatio as { value?: string; width?: number; height?: number })
      : undefined;

  // Fall back to standard width/height from params
  const width = p?.width || graphRatio?.width;
  const height = p?.height || graphRatio?.height;
  if (!aspectRatio && width && height) {
    const label = graphRatio
      ? graphRatio.value
      : typeof storedRatio === 'string'
      ? storedRatio
      : undefined;
    aspectRatio = { value: label || `${width}:${height}`, width, height };
  }

  // For video engines: preserve string aspectRatio when no width/height conversion is available
  if (!aspectRatio && p?.aspectRatio && typeof p.aspectRatio === 'string') {
    aspectRatio = p.aspectRatio;
  }

  // Build images from sourceImage or images array
  // meta.images / meta.sourceImage are attacker-writable (imageMetaSchema is a looseObject):
  // a URL that is not a first-party media host must not be handed to the form, whose
  // inputs auto-fetch sources client-side. Legit stored values are always orchestrator
  // blobs or the image CDN (the form re-uploads anything else before submit), so dropping
  // foreign hosts here is behavior-preserving. Drops are logged (host only — stored URLs
  // may carry signatures) to measure the false-positive rate before this ever hardens
  // further. ClickUp 868maend5.
  const imageLocation = clientEnv.NEXT_PUBLIC_IMAGE_LOCATION;
  let images: { url: string; width: number; height: number }[] | undefined;
  if (p?.sourceImage) {
    if (isMediaHost(p.sourceImage?.url, imageLocation)) {
      images = [
        {
          url: p.sourceImage.url,
          width: p.sourceImage.width,
          height: p.sourceImage.height,
        },
      ];
    } else {
      logToAxiom({
        name: 'generation-meta-url-host-dropped',
        type: 'warning',
        details: {
          key: 'sourceImage',
          host: logHostOf(p.sourceImage?.url as string),
        },
      }).catch(() => null);
    }
  } else if (Array.isArray(p?.images)) {
    // Guard against a non-array `images` (malformed/legacy stored params): a bare
    // `p.images.map(...)` throws "e.images.map is not a function" while shaping
    // generation data → generation.getGenerationData 500s. Only map when it's
    // actually an array; otherwise leave images undefined.
    const mapped = p.images.map((img) => {
      if (!isMediaHost(img?.url, imageLocation)) {
        logToAxiom({
          name: 'generation-meta-url-host-dropped',
          type: 'warning',
          details: {
            key: 'images',
            host: logHostOf(img?.url as string),
          },
        }).catch(() => null);
        return null;
      }
      return {
        url: img.url,
        width: img.width,
        height: img.height,
      };
    });
    images = mapped.filter((img) => img !== null);
    if (images.length === 0) images = undefined;
  }

  // Destructure consumed/internal fields and legacy-named fields;
  // pass everything else through so engine-specific params (duration,
  // enablePromptEnhancer, style, mode, resolution, etc.) flow automatically.
  const {
    // Consumed during computation above — don't pass through
    width: _w,
    height: _h,
    sourceImage: _si,
    fluxUltraAspectRatio: _fuar,
    // Internal fields used for inference/resolution, not graph nodes
    process: _process,
    engine: _engine,
    fluxMode: _fluxMode,
    draft: _draft, // Images name draft by workflow key; re-applied below for video only
    turbo: _turbo, // Legacy Wan field — now mapped to 'draft' node
    // Legacy field names that map to different graph node keys
    openAITransparentBackground,
    openAIQuality,
    baseModel: _legacyBaseModel, // Read by inferBaseModel; written back below
    // Overridden by computed values below
    workflow: _wf,
    aspectRatio: _ar,
    images: _imgs,
    transformations: _transformations,
    ...rest
  } = params;

  // Map transformations (legacy 'type' → 'workflow')
  const mappedTransformations = mapTransformations(
    _transformations as Array<Record<string, unknown>>
  );

  // Legacy Wan data stored this node as 'turbo'.
  const isVideoWorkflow =
    typeof workflow === 'string' &&
    ['txt2vid', 'img2vid', 'vid2vid'].some((prefix) => workflow.startsWith(prefix));
  const videoDraft = isVideoWorkflow ? _draft ?? _turbo ?? undefined : undefined;

  // Draft's steps/cfgScale/sampler only cohere with its accelerator (SD's injected LoRA, Flux's
  // draft build): kept when the remix lands back on the draft workflow, dropped anywhere else. An
  // image draft is named by its WORKFLOW KEY with no `draft` field; only video stores the flag.
  const incomingWorkflow =
    typeof _wf === 'string' ? _wf : typeof _process === 'string' ? _process : '';
  const wasImageDraft = !isVideoWorkflow && (incomingWorkflow.endsWith(':draft') || !!_draft);

  const passthrough: Record<string, unknown> = { ...rest };
  if (wasImageDraft && workflow !== DRAFT_WORKFLOW) {
    delete passthrough.steps;
    delete passthrough.cfgScale;
    delete passthrough.sampler;
  }

  return removeEmpty({
    ...passthrough,
    workflow,
    ...selection,
    aspectRatio,
    images,
    transformations: mappedTransformations,
    ...(videoDraft != null && { draft: !!videoDraft }),
    // Upscales stored before the model selector ran FlashVSR; their x3 is invalid for RelayVSR.
    ...(workflow === 'vid2vid:upscale' &&
      rest.videoUpscaler == null && { videoUpscaler: 'flashvsr' }),
    // Map legacy field names to graph node keys
    ...(openAITransparentBackground != null && { transparent: openAITransparentBackground }),
    ...(openAIQuality != null && { quality: openAIQuality }),
  });
}

/**
 * Permissive context for display-only graph resolution. Generous limits and
 * full access so user gating/limits never fail the structural parse — we only
 * read the resulting node partition (input vs computed), never the values.
 */
const DISPLAY_GENERATION_CTX: GenerationCtx = {
  limits: { maxQuantity: 100, maxResources: 100, vidQuantity: 100 },
  user: { isMember: true, tier: 'gold' },
};

/** Minimal resource shape needed to resolve the graph for display purposes. */
type DisplayResource = {
  id: number;
  baseModel?: string | null;
  model: { type: string };
  strength?: number | null;
};

/**
 * For on-site generation metadata, resolves which meta keys correspond to real
 * generator *input* nodes by running the data through the generation graph and
 * keeping only `kind: 'node'` entries — dropping computed/derived nodes
 * (workflow, ecosystem, triggerWords, etc.). This lets metadata display follow
 * the graph instead of a hand-maintained whitelist.
 *
 * `prompt`/`negativePrompt` are omitted (the UI renders them on their own), and
 * the result is intersected with the meta that's actually present. Returns null
 * when the data can't be resolved through the graph (foreign or incomplete
 * metadata) — callers should fall back to showing all keys.
 */
export function getGenerationDisplayKeys(
  meta: Record<string, unknown>,
  resources: DisplayResource[]
): string[] | null {
  try {
    const enriched = resources as unknown as GenerationResource[];
    const input = {
      ...mapDataToGraphInput(meta, enriched),
      ...splitResourcesByType(enriched),
    };
    const result = generationHub.parse(reconcileSelectors(input).raw, DISPLAY_GENERATION_CTX);
    if (!result.success) return null;

    // Input fields = emitted data minus `computedKeys`. The `meta[key] != null` filter below
    // bounds any discrepancy: a field absent from the payload cannot be reported.
    const computed = new Set(result.computedKeys ?? []);
    return Object.keys(result.data)
      .filter((key) => !computed.has(key))
      .filter((key) => key !== 'prompt' && key !== 'negativePrompt' && meta[key] != null);
  } catch {
    return null;
  }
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
