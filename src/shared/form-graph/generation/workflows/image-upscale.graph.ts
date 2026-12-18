import { z } from 'zod';
import { QUICK_UPSCALERS, type QuickUpscaler } from '~/shared/constants/basemodel.constants';
import { defineGraph } from 'form-graph';
import type { GenerationCtx } from '~/shared/generation/context';
import { unselectableVersionIds, type GateRuleView } from '~/shared/generation/gates';
import { filterVersionGroup, type VersionGroup } from '../checkpoint';
import { imagesDef, resourceSchema, resourceInputSchema, type ResourceData } from '../defs';

/**
 * Image upscale (img2img:upscale).
 * Standalone — no ecosystem. Batch of up to 10 images; each image is
 * adaptively assigned the best usable multiplier, and the selection resets
 * to the default when the current one stops being useful for every image in
 * the batch (a `correct` policy).
 */

const MAX_OUTPUT_RESOLUTION = 4096;
const MAX_UPSCALE_IMAGES = 10;
const UPSCALE_MULTIPLIERS = [1.5, 2, 2.5, 3] as const;
const UPSCALE_RESOLUTIONS = [
  { label: '2K', value: 2048 },
  { label: '4K', value: 3840 },
] as const;

export type UpscaleSelection =
  | { type: 'multiplier'; multiplier: number }
  | { type: 'resolution'; resolution: number };

export interface UpscaleMultiplierOption {
  label: string;
  multiplier: number;
  width: number;
  height: number;
  disabled: boolean;
}

export interface UpscaleResolutionOption {
  label: string;
  resolution: number;
  width: number;
  height: number;
  disabled: boolean;
}

export interface ImageAnnotation {
  label: string;
  color: 'green' | 'yellow' | 'red';
  tooltip?: string;
}

export interface UpscaleSelectionMeta {
  sourceWidth: number | undefined;
  sourceHeight: number | undefined;
  maxOutputResolution: number;
  multiplierOptions: UpscaleMultiplierOption[];
  resolutionOptions: UpscaleResolutionOption[];
  canUpscale: boolean;
  imageCount: number;
}

function scaleToLongSide(sourceWidth: number, sourceHeight: number, target: number) {
  return target / Math.max(sourceWidth, sourceHeight);
}

/** .NET `Math.Round`, which the orchestrator sizes the output with: an exact .5 goes to the even neighbour. */
function roundHalfToEven(n: number) {
  const floor = Math.floor(n);
  const fraction = n - floor;
  if (Math.abs(fraction - 0.5) > 1e-9) return Math.round(n);
  return floor % 2 === 0 ? floor : floor + 1;
}

/** The orchestrator's output size for source × scale, so the shown size is the one it returns. */
function computeUpscaleDimensions(
  sourceWidth: number,
  sourceHeight: number,
  target: number
): { width: number; height: number } {
  const scale = scaleToLongSide(sourceWidth, sourceHeight, target);
  return {
    width: roundHalfToEven(sourceWidth * scale),
    height: roundHalfToEven(sourceHeight * scale),
  };
}

const quickUpscaler = (upscalerId: number | undefined) =>
  QUICK_UPSCALERS.find((upscaler) => upscaler.versionId === upscalerId);

function upscalerLimitRefusal(
  { label, limits }: QuickUpscaler,
  { width, height }: { width?: number; height?: number },
  scale: number
): string | undefined {
  if (!limits || !width || !height) return undefined;
  const shortSide = Math.min(width, height);
  if (limits.minSourceSide && shortSide < limits.minSourceSide)
    return `${label} needs at least ${limits.minSourceSide}px on each side`;
  if (limits.maxSourcePixels && width * height > limits.maxSourcePixels) {
    const side = Math.round(Math.sqrt(limits.maxSourcePixels));
    return `Over ${side}x${side} pixels, too large for ${label}`;
  }
  if (limits.maxAspectRatio && Math.max(width, height) > limits.maxAspectRatio * shortSide)
    return `${label} takes aspect ratios up to ${limits.maxAspectRatio}:1`;
  if (limits.maxScale && scale > limits.maxScale)
    return `${label} upscales by at most x${limits.maxScale}`;
  return undefined;
}

/**
 * The imageUpscaler `model`: the orchestrator runs some upscalers by name, not AIR
 * (`QuickUpscaler.model`), and an image past an upscaler's limits goes to its fallback.
 */
export function upscalerStepModel(
  upscalerId: number,
  air: string,
  source: { width?: number; height?: number },
  scale: number
): string {
  const quick = quickUpscaler(upscalerId);
  if (quick?.fallback && upscalerLimitRefusal(quick, source, scale)) return quick.fallback.air;
  return quick?.model ?? air;
}

function isMultiplierValid(sourceWidth: number, sourceHeight: number, multiplier: number): boolean {
  const target = Math.max(sourceWidth, sourceHeight) * multiplier;
  const dims = computeUpscaleDimensions(sourceWidth, sourceHeight, target);
  return Math.max(dims.width, dims.height) <= MAX_OUTPUT_RESOLUTION;
}

function findEffectiveMultiplier(
  sourceWidth: number,
  sourceHeight: number,
  selectedMultiplier: number
): number | null {
  const candidates = [...UPSCALE_MULTIPLIERS]
    .filter((m) => m <= selectedMultiplier)
    .sort((a, b) => b - a);

  for (const multiplier of candidates) {
    if (isMultiplierValid(sourceWidth, sourceHeight, multiplier)) {
      return multiplier;
    }
  }
  return null;
}

const upscaleSelectionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('multiplier'), multiplier: z.number() }),
  z.object({ type: z.literal('resolution'), resolution: z.number() }),
]);
const upscaleSelectionInput = upscaleSelectionSchema.optional();

const DEFAULT_PICK = {
  id: QUICK_UPSCALERS.find((upscaler) => upscaler.isDefault)!.versionId,
  model: { type: 'Upscaler' },
} as ResourceData;

const UPSCALER_VERSIONS: VersionGroup = {
  options: QUICK_UPSCALERS.map(({ label, versionId }) => ({ label, value: versionId })),
};

/** A refusal with no fallback: the orchestrator would fail the step. */
function blockingRefusal(
  upscaler: QuickUpscaler | undefined,
  source: { width?: number; height?: number },
  scale: number
): string | undefined {
  return upscaler && !upscaler.fallback ? upscalerLimitRefusal(upscaler, source, scale) : undefined;
}

const UPSCALER_INPUT = resourceInputSchema.optional();

/**
 * `run` is passed only by Hi-res Fix, where source and scale are fixed: a pick past its limits with
 * no fallback goes back to the default. Elsewhere a size is disabled when no image in the batch can
 * reach it, and an image it can't take is left out.
 */
export function upscalerDef(
  gateRules: GateRuleView[] | undefined,
  run?: { source: { width?: number; height?: number }; scale: number }
) {
  const gated = unselectableVersionIds(gateRules ?? []);
  return {
    input: UPSCALER_INPUT,
    output: resourceSchema,
    default: DEFAULT_PICK,
    correct: (value: ResourceData) =>
      run && blockingRefusal(quickUpscaler(value.id), run.source, run.scale)
        ? { value: DEFAULT_PICK, reason: 'upscaler_limits' }
        : undefined,
    meta: (value: ResourceData | undefined) => ({
      // The workflow can't run without one, so the form offers no remove.
      required: true,
      options: {
        canGenerate: true,
        resources: [{ type: 'Upscaler' }],
        excludeIds: [...gated, ...(value ? [value.id] : [])],
      },
      versions: filterVersionGroup(UPSCALER_VERSIONS, gated),
    }),
  };
}

function upscaleTarget(
  image: { width?: number; height?: number },
  selection: UpscaleSelection
): { width: number; height: number; effectiveMultiplier: number } | null {
  if (!image.width || !image.height) return null;

  if (selection.type === 'resolution') {
    const maxDim = Math.max(image.width, image.height);
    if (maxDim >= selection.resolution) return null;
    const dims = computeUpscaleDimensions(image.width, image.height, selection.resolution);
    if (Math.max(dims.width, dims.height) > MAX_OUTPUT_RESOLUTION) return null;
    const effectiveMultiplier = scaleToLongSide(image.width, image.height, selection.resolution);
    return { ...dims, effectiveMultiplier };
  }

  const effective = findEffectiveMultiplier(image.width, image.height, selection.multiplier);
  if (effective === null) return null;
  const target = Math.max(image.width, image.height) * effective;
  const dims = computeUpscaleDimensions(image.width, image.height, target);
  return { ...dims, effectiveMultiplier: effective };
}

function usableTarget(
  image: { width?: number; height?: number },
  selection: UpscaleSelection,
  upscaler: QuickUpscaler | undefined
) {
  const target = upscaleTarget(image, selection);
  return target && !blockingRefusal(upscaler, image, target.effectiveMultiplier) ? target : null;
}

export const imageUpscale = defineGraph<GenerationCtx>()
  .field('images', imagesDef({ min: 1, max: MAX_UPSCALE_IMAGES }))
  .field('upscaler', ({ _ext }) => upscalerDef(_ext.gateRules))
  .field('upscaleSelection', ({ images, upscaler }) => {
    const quick = quickUpscaler(upscaler?.id);
    const batch = images ?? [];
    const firstImage = batch[0];
    const sourceWidth = firstImage?.width;
    const sourceHeight = firstImage?.height;

    const multiplierOptions: UpscaleMultiplierOption[] =
      sourceWidth && sourceHeight
        ? UPSCALE_MULTIPLIERS.map((multiplier) => {
            const target = Math.max(sourceWidth, sourceHeight) * multiplier;
            const dims = computeUpscaleDimensions(sourceWidth, sourceHeight, target);
            const disabled =
              batch.length > 0
                ? batch.every((img) => {
                    if (!img.width || !img.height) return true;
                    return (
                      !isMultiplierValid(img.width, img.height, multiplier) ||
                      !!blockingRefusal(quick, img, multiplier)
                    );
                  })
                : true;
            return { label: `x${multiplier}`, multiplier, ...dims, disabled };
          })
        : [];

    const resolutionOptions: UpscaleResolutionOption[] =
      sourceWidth && sourceHeight
        ? UPSCALE_RESOLUTIONS.map(({ label, value: targetRes }) => {
            const dims = computeUpscaleDimensions(sourceWidth, sourceHeight, targetRes);
            const disabled =
              batch.length > 0
                ? batch.every((img) => {
                    if (!img.width || !img.height) return true;
                    const maxDim = Math.max(img.width, img.height);
                    if (maxDim >= targetRes) return true;
                    const imgDims = computeUpscaleDimensions(img.width, img.height, targetRes);
                    return (
                      Math.max(imgDims.width, imgDims.height) > MAX_OUTPUT_RESOLUTION ||
                      !!blockingRefusal(
                        quick,
                        img,
                        scaleToLongSide(img.width, img.height, targetRes)
                      )
                    );
                  })
                : true;
            return { label, resolution: targetRes, ...dims, disabled };
          })
        : [];

    const defaultMultiplier = multiplierOptions.find((o) => !o.disabled);
    const defaultValue: UpscaleSelection | undefined = defaultMultiplier
      ? { type: 'multiplier', multiplier: defaultMultiplier.multiplier }
      : undefined;

    const canUpscale =
      multiplierOptions.some((o) => !o.disabled) || resolutionOptions.some((o) => !o.disabled);

    /** Is the selection still useful for at least one image in the batch? */
    const isUseful = (value: UpscaleSelection): boolean =>
      batch.length === 0 || batch.some((img) => usableTarget(img, value, quick) !== null);

    return {
      input: upscaleSelectionInput,
      output: upscaleSelectionSchema,
      default: defaultValue,
      // A selection that stopped being useful for every image
      // in the batch resets to the first available option
      correct: (value: UpscaleSelection) =>
        defaultValue && !isUseful(value)
          ? { value: defaultValue, reason: 'selection_useless_for_batch' }
          : undefined,
      meta: {
        sourceWidth,
        sourceHeight,
        maxOutputResolution: MAX_OUTPUT_RESOLUTION,
        multiplierOptions,
        resolutionOptions,
        canUpscale,
        imageCount: batch.length,
      } satisfies UpscaleSelectionMeta,
    };
  })
  .computed('targetDimensions', ({ images, upscaleSelection, upscaler }) => {
    const batch = images ?? [];
    const selection = upscaleSelection;
    if (!selection || batch.length === 0) return [];
    const quick = quickUpscaler(upscaler?.id);
    return batch.map((image) => usableTarget(image, selection, quick));
  })
  .computed('annotations', ({ images, upscaleSelection, upscaler }): (ImageAnnotation | null)[] => {
    const batch = images ?? [];
    const selection = upscaleSelection;
    if (!selection || batch.length === 0) return [];
    const quick = quickUpscaler(upscaler?.id);

    const annotate = (image: { width?: number; height?: number }): ImageAnnotation => {
      if (!image.width || !image.height) {
        return { label: 'No dims', color: 'red' as const, tooltip: 'Missing dimensions' };
      }

      if (selection.type === 'resolution') {
        const maxDim = Math.max(image.width, image.height);
        if (maxDim >= selection.resolution) {
          return {
            label: 'Excluded',
            color: 'red' as const,
            tooltip: `Already at or above ${selection.resolution}px`,
          };
        }
        const dims = computeUpscaleDimensions(image.width, image.height, selection.resolution);
        if (Math.max(dims.width, dims.height) > MAX_OUTPUT_RESOLUTION) {
          return {
            label: 'Excluded',
            color: 'red' as const,
            tooltip: `Would exceed ${MAX_OUTPUT_RESOLUTION}px max`,
          };
        }
        return { label: `${dims.width}x${dims.height}`, color: 'green' as const };
      }

      const effective = findEffectiveMultiplier(image.width, image.height, selection.multiplier);
      if (effective === null) {
        return {
          label: 'Excluded',
          color: 'red' as const,
          tooltip: 'No valid multiplier — image too large',
        };
      }
      if (effective < selection.multiplier) {
        return {
          label: `x${effective}`,
          color: 'yellow' as const,
          tooltip: `Downgraded from x${selection.multiplier} to x${effective}`,
        };
      }
      return { label: `x${effective}`, color: 'green' as const };
    };

    return batch.map((image) => {
      const annotation = annotate(image);
      const target = upscaleTarget(image, selection);
      if (annotation.color === 'red' || !quick || !target) return annotation;
      const refusal = upscalerLimitRefusal(quick, image, target.effectiveMultiplier);
      if (!refusal) return annotation;
      if (!quick.fallback) return { label: 'Excluded', color: 'red' as const, tooltip: refusal };
      return {
        label: annotation.label,
        color: 'yellow' as const,
        tooltip: [annotation.tooltip, `${refusal}: upscaled with ${quick.fallback.label}`]
          .filter(Boolean)
          .join('. '),
      };
    });
  });
