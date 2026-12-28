/**
 * The one statement of the custom-training-base-model weights rule: a pasted base model must ship
 * SafeTensor weights. The main app reads the format off its ModelFile metadata (`'SafeTensor'`);
 * the training studio reads the orchestrator's resolved FileFormat (`'safeTensor'`) — the same fact
 * in two spellings, so the comparison is case-insensitive. `no-divergent-safetensor-rule` keeps
 * both consumers importing from here instead of restating the literal.
 */
export function isSafeTensorFormat(format: string | null | undefined): boolean {
  return typeof format === 'string' && format.toLowerCase() === 'safetensor';
}

export const NON_SAFETENSOR_CUSTOM_MODEL_MESSAGE =
  'Custom model does not have a SafeTensor file. Please choose another model.';

/**
 * Custom base checkpoints refused for training in both trainers, whatever the ops `blockedModels`
 * list in `training:status` holds. Keyed by Civitai model id so every version of the model is caught.
 * - 53761: blocked before this list existed (was the main app's `blockedCustomModels`).
 * - 2855007 Anima-2.9B: a layer-expanded Anima, not the architecture the Anima trainer targets.
 */
const BLOCKED_CUSTOM_MODEL_IDS = new Set([53761, 2855007]);

export function isBlockedCustomModelId(modelId: number): boolean {
  return BLOCKED_CUSTOM_MODEL_IDS.has(modelId);
}

/** Matches the model id in an AIR (`urn:air:…:civitai:<model>@<version>` or `civitai:<model>@<version>`). */
export function isBlockedCustomModel(air: string): boolean {
  const modelId = /(?:^|:)civitai:(\d+)(?:@|$)/.exec(air.trim())?.[1];
  return modelId !== undefined && isBlockedCustomModelId(Number(modelId));
}

export const BLOCKED_CUSTOM_MODEL_MESSAGE =
  'This custom model is blocked from training. Pick another.';

/** The AIR names no version, or names a version of another model than the one it says. */
export const MISSING_CUSTOM_MODEL_MESSAGE =
  'Custom model could not be found. Check that the AIR names an existing model version.';

export const NOT_CHECKPOINT_CUSTOM_MODEL_MESSAGE =
  'Custom model is not a checkpoint. Pick a checkpoint to train on.';

/** The version a custom base AIR's version id names, as the caller's lookup read it. */
export interface ResolvedCustomModel {
  modelId: number;
  isCheckpoint: boolean;
  format: string | null | undefined;
}

/**
 * Why a custom base can't be trained on, or null when it can: the one decision both trainers make,
 * each off its own lookup (the main app's ModelVersion row, the studio's orchestrator resource).
 * `resolved` is undefined when the version id names nothing.
 */
export function customModelRefusal(
  requestedModelId: number,
  resolved: ResolvedCustomModel | undefined
): string | null {
  if (
    isBlockedCustomModelId(requestedModelId) ||
    (resolved && isBlockedCustomModelId(resolved.modelId))
  )
    return BLOCKED_CUSTOM_MODEL_MESSAGE;
  // A version id paired with another model's id names nothing that exists.
  if (!resolved || resolved.modelId !== requestedModelId) return MISSING_CUSTOM_MODEL_MESSAGE;
  if (!resolved.isCheckpoint) return NOT_CHECKPOINT_CUSTOM_MODEL_MESSAGE;
  if (!isSafeTensorFormat(resolved.format)) return NON_SAFETENSOR_CUSTOM_MODEL_MESSAGE;
  return null;
}
