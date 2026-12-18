import { z } from 'zod';
import {
  BRIA_UPSCALER,
  BRIA_UPSCALER_LIMITS,
  BRIA_UPSCALER_MODEL,
  DEFAULT_UPSCALER_AIR,
  RELAYVSR_MAX_SOURCE_PIXELS,
  RELAYVSR_UPSCALER,
  RELAYVSR_UPSCALER_MODEL,
} from '~/shared/constants/basemodel.constants';
import { defineGraph } from 'form-graph';
import type { GenerationCtx } from '~/shared/generation/context';
import { unselectableVersionIds } from '~/shared/generation/gates';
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

export function exceedsRelayVsrSource(image: { width?: number; height?: number }): boolean {
  return !!image.width && !!image.height && image.width * image.height > RELAYVSR_MAX_SOURCE_PIXELS;
}

/** Why the orchestrator would refuse this image for Bria Upscale Exact, or undefined. */
function briaUpscalerRefusal(
  { width, height }: { width?: number; height?: number },
  selection: UpscaleSelection
): string | undefined {
  if (!width || !height) return undefined;
  const { minSourceSide, maxSourcePixels, maxAspectRatio, maxScale } = BRIA_UPSCALER_LIMITS;
  const shortSide = Math.min(width, height);
  if (shortSide < minSourceSide)
    return `Bria Upscale Exact needs at least ${minSourceSide}px on each side`;
  if (width * height > maxSourcePixels)
    return 'Over 2048x2048 pixels, too large for Bria Upscale Exact';
  if (Math.max(width, height) > maxAspectRatio * shortSide)
    return `Bria Upscale Exact takes aspect ratios up to ${maxAspectRatio}:1`;
  if (
    selection.type === 'resolution' &&
    scaleToLongSide(width, height, selection.resolution) > maxScale
  )
    return `Bria Upscale Exact upscales by at most x${maxScale}`;
  return undefined;
}

/**
 * The imageUpscaler `model` for this upscaler and source. The orchestrator runs RelayVSR and Bria
 * Upscale Exact by name, not AIR. A source past RelayVSR's limit falls back to Remacri.
 */
export function upscalerStepModel(
  upscalerId: number,
  air: string,
  source: { width?: number; height?: number }
): string {
  if (upscalerId === BRIA_UPSCALER.versionId) return BRIA_UPSCALER_MODEL;
  if (upscalerId !== RELAYVSR_UPSCALER.versionId) return air;
  return exceedsRelayVsrSource(source) ? DEFAULT_UPSCALER_AIR : RELAYVSR_UPSCALER_MODEL;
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
  id: RELAYVSR_UPSCALER.versionId,
  model: { type: 'Upscaler' },
} as ResourceData;

const upscalerMeta = (excludeIds: number[], versions?: VersionGroup) => ({
  // The workflow can't run without one, so the form offers no remove.
  required: true,
  options: { canGenerate: true, resources: [{ type: 'Upscaler' }], excludeIds },
  versions,
});

const UPSCALER_VERSIONS: VersionGroup = {
  options: [
    { label: 'RelayVSR', value: RELAYVSR_UPSCALER.versionId },
    { label: 'Bria Upscale Exact', value: BRIA_UPSCALER.versionId },
  ],
};

/** An Upscaler-type resource with a pinned default. */
const UPSCALER = {
  input: resourceInputSchema.optional(),
  output: resourceSchema,
  default: DEFAULT_PICK,
};

/** Bria Upscale Exact only takes an image the user supplies, never an earlier step's output. */
export const HIRES_UPSCALER = {
  ...UPSCALER,
  correct: (value: ResourceData) =>
    value.id === BRIA_UPSCALER.versionId
      ? { value: DEFAULT_PICK, reason: 'upscaler_unsupported' }
      : undefined,
  meta: (value: ResourceData | undefined) =>
    upscalerMeta([BRIA_UPSCALER.versionId, ...(value ? [value.id] : [])]),
};

export const imageUpscale = defineGraph<GenerationCtx>()
  .field('images', imagesDef({ min: 1, max: MAX_UPSCALE_IMAGES }))
  .field('upscaler', ({ _ext }) => {
    const gated = unselectableVersionIds(_ext.gateRules ?? []);
    return {
      ...UPSCALER,
      meta: (value: ResourceData | undefined) =>
        upscalerMeta(
          [...gated, ...(value ? [value.id] : [])],
          filterVersionGroup(UPSCALER_VERSIONS, gated)
        ),
    };
  })
  .field('upscaleSelection', ({ images }) => {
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
                    return !isMultiplierValid(img.width, img.height, multiplier);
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
                    return Math.max(imgDims.width, imgDims.height) > MAX_OUTPUT_RESOLUTION;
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
    const isUseful = (value: UpscaleSelection): boolean => {
      if (batch.length === 0) return true;
      if (value.type === 'multiplier') {
        return batch.some(
          (img) =>
            img.width &&
            img.height &&
            findEffectiveMultiplier(img.width, img.height, value.multiplier) !== null
        );
      }
      return batch.some((img) => {
        if (!img.width || !img.height) return false;
        const maxDim = Math.max(img.width, img.height);
        if (maxDim >= value.resolution) return false;
        const dims = computeUpscaleDimensions(img.width, img.height, value.resolution);
        return Math.max(dims.width, dims.height) <= MAX_OUTPUT_RESOLUTION;
      });
    };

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
    const isBria = upscaler?.id === BRIA_UPSCALER.versionId;

    return batch.map(
      (image): { width: number; height: number; effectiveMultiplier: number } | null => {
        if (!image.width || !image.height) return null;
        if (isBria && briaUpscalerRefusal(image, selection)) return null;

        if (selection.type === 'resolution') {
          const maxDim = Math.max(image.width, image.height);
          if (maxDim >= selection.resolution) return null;
          const dims = computeUpscaleDimensions(image.width, image.height, selection.resolution);
          if (Math.max(dims.width, dims.height) > MAX_OUTPUT_RESOLUTION) return null;
          const effectiveMultiplier = scaleToLongSide(
            image.width,
            image.height,
            selection.resolution
          );
          return { ...dims, effectiveMultiplier };
        }

        const effective = findEffectiveMultiplier(image.width, image.height, selection.multiplier);
        if (effective === null) return null;
        const target = Math.max(image.width, image.height) * effective;
        const dims = computeUpscaleDimensions(image.width, image.height, target);
        return { ...dims, effectiveMultiplier: effective };
      }
    );
  })
  .computed('annotations', ({ images, upscaleSelection, upscaler }): (ImageAnnotation | null)[] => {
    const batch = images ?? [];
    const selection = upscaleSelection;
    if (!selection || batch.length === 0) return [];
    const isRelayVsr = upscaler?.id === RELAYVSR_UPSCALER.versionId;
    const isBria = upscaler?.id === BRIA_UPSCALER.versionId;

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
      const refusal = isBria ? briaUpscalerRefusal(image, selection) : undefined;
      if (refusal && annotation.color !== 'red')
        return { label: 'Excluded', color: 'red' as const, tooltip: refusal };
      if (!isRelayVsr || !exceedsRelayVsrSource(image) || annotation.color === 'red') {
        return annotation;
      }
      return {
        label: annotation.label,
        color: 'yellow' as const,
        tooltip: [
          annotation.tooltip,
          'Over 2048x2048 pixels, too large for RelayVSR: upscaled with Remacri',
        ]
          .filter(Boolean)
          .join('. '),
      };
    });
  });
