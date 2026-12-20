import { minimaxVersionIds } from '~/shared/generation/version-ids';

/**
 * Where a mature source image is pointed instead of Flux 3 Video. The self-hosted build, not the
 * hosted or Max ones: those run behind a provider content filter of their own.
 */
export const MATURE_SOURCE_ALTERNATIVE = {
  baseModel: 'MiniMax H3',
  modelId: minimaxVersionIds.comfy,
  label: 'MiniMax H3',
} as const;

export const FLUX3_MATURE_SOURCE_MESSAGE = `Flux 3 Video can't animate images rated above PG-13: its provider rejects them. Try ${MATURE_SOURCE_ALTERNATIVE.label} instead.`;

/** Added to a provider refusal, which does not say whether the image, the prompt or the output tripped it. */
export const MATURE_SOURCE_HINT = `If your source image is rated above PG-13, try ${MATURE_SOURCE_ALTERNATIVE.label} instead.`;

/** On a source image with no generation metadata, before the run: the cap is the orchestrator's call. */
export const UNMARKED_SOURCE_IMAGE_HINT =
  "No generation metadata found, so results from this image may be limited to PG-13. If it's a Civitai image, use its Download button or drag it in from the site.";

export const UNMARKED_SOURCE_IMAGES_HINT =
  "No generation metadata found on some of these images, so results may be limited to PG-13. If they're Civitai images, use their Download button or drag them in from the site.";

/** Shown when a run is limited to PG-13 because of its source image. */
export const UNMARKED_SOURCE_IMAGE_MESSAGE =
  "We couldn't confirm this source image was generated, so results are limited to PG-13. If it's a Civitai image, use its Download button or drag it in from the site.";
