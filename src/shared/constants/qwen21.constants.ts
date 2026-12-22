import { getGenerationSettings } from '@civitai/shared/basemodel2';

/** Qwen 2.1 create dimensions must be multiples of 32 and at most 2048 per side. */
export const qwen21ResolutionOptions = ['1K', '2K'] as const;
export type Qwen21Resolution = (typeof qwen21ResolutionOptions)[number];

/** 1K is sized by area (about 1MP), not by pinning the long edge: 2K stays capped by the 2048 side limit. */
export const qwen21AspectRatios = {
  '1K': [
    { label: '16:9', value: '16:9', width: 1344, height: 768 },
    { label: '4:3', value: '4:3', width: 1152, height: 864 },
    { label: '1:1', value: '1:1', width: 1024, height: 1024 },
    { label: '3:4', value: '3:4', width: 864, height: 1152 },
    { label: '9:16', value: '9:16', width: 768, height: 1344 },
  ],
  '2K': [
    { label: '16:9', value: '16:9', width: 2048, height: 1152 },
    { label: '4:3', value: '4:3', width: 2048, height: 1536 },
    { label: '1:1', value: '1:1', width: 2048, height: 2048 },
    { label: '3:4', value: '3:4', width: 1536, height: 2048 },
    { label: '9:16', value: '9:16', width: 1152, height: 2048 },
  ],
};

export const QWEN21_TURBO_BASE_MODEL = 'Qwen 2.1 Turbo';

export const qwen21VersionIds = {
  standard: getGenerationSettings('Qwen 2.1')?.defaultVersionId,
  turbo: getGenerationSettings(QWEN21_TURBO_BASE_MODEL)?.defaultVersionId,
} as const;

/**
 * The AIR to submit as `diffusionModel`, or `undefined` for the official 2.1 and 2.1-turbo
 * versions: the orchestrator already holds those weights, and naming them makes it fetch our copy.
 */
export function qwen21DiffusionModel(
  model: { id: number } | null | undefined,
  airs: { getOrThrow: (id: number) => string }
) {
  if (!model) return undefined;
  return model.id === qwen21VersionIds.standard || model.id === qwen21VersionIds.turbo
    ? undefined
    : airs.getOrThrow(model.id);
}
