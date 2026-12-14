import { describe, expect, it } from 'vitest';
import {
  BLOCKED_CUSTOM_MODEL_MESSAGE,
  customModelRefusal,
  isBlockedCustomModel,
  isSafeTensorFormat,
  MISSING_CUSTOM_MODEL_MESSAGE,
  NON_SAFETENSOR_CUSTOM_MODEL_MESSAGE,
  NOT_CHECKPOINT_CUSTOM_MODEL_MESSAGE,
} from '../training-custom-model';

/**
 * Both spellings of the same fact must pass: the main app reads `'SafeTensor'` off ModelFile
 * metadata, the training studio reads `'safeTensor'` off the orchestrator's FileFormat. Everything
 * else — including `'unknown'` and a missing format — refuses, mirroring checkCustomModel's
 * strictness (anything not positively SafeTensor is not trainable).
 */
describe('isSafeTensorFormat', () => {
  it('accepts both producers’ spellings', () => {
    expect(isSafeTensorFormat('SafeTensor')).toBe(true);
    expect(isSafeTensorFormat('safeTensor')).toBe(true);
  });

  it('refuses every other format, absent included', () => {
    expect(isSafeTensorFormat('PickleTensor')).toBe(false);
    expect(isSafeTensorFormat('pickleTensor')).toBe(false);
    expect(isSafeTensorFormat('unknown')).toBe(false);
    expect(isSafeTensorFormat('diffusers')).toBe(false);
    expect(isSafeTensorFormat('')).toBe(false);
    expect(isSafeTensorFormat(null)).toBe(false);
    expect(isSafeTensorFormat(undefined)).toBe(false);
  });
});

describe('isBlockedCustomModel', () => {
  it('blocks every version of a blocked model, in either AIR form', () => {
    expect(isBlockedCustomModel('urn:air:anima:checkpoint:civitai:2855007@3224434')).toBe(true);
    expect(isBlockedCustomModel('urn:air:anima:checkpoint:civitai:2855007@9999999')).toBe(true);
    expect(isBlockedCustomModel(' civitai:2855007@3224434 ')).toBe(true);
    expect(isBlockedCustomModel('urn:air:sd1:checkpoint:civitai:53761@285757')).toBe(true);
  });

  it('leaves other models alone, including ids that only share digits', () => {
    expect(isBlockedCustomModel('urn:air:anima:checkpoint:civitai:2458426@2945208')).toBe(false);
    expect(isBlockedCustomModel('urn:air:anima:checkpoint:civitai:28550071@1')).toBe(false);
    expect(isBlockedCustomModel('urn:air:anima:checkpoint:civitai:1@2855007')).toBe(false);
    expect(isBlockedCustomModel('anima')).toBe(false);
  });
});

// Checkpoint-only custom bases and the AIR/version model match were decided in PR #11873.
describe('customModelRefusal', () => {
  const checkpoint = { modelId: 133005, isCheckpoint: true, format: 'SafeTensor' };

  it('accepts a SafeTensor checkpoint of the model the AIR names', () => {
    expect(customModelRefusal(133005, checkpoint)).toBeNull();
  });

  it.each([
    ['no version', undefined, MISSING_CUSTOM_MODEL_MESSAGE],
    ["another model's version", { ...checkpoint, modelId: 699409 }, MISSING_CUSTOM_MODEL_MESSAGE],
    ['a LoRA', { ...checkpoint, isCheckpoint: false }, NOT_CHECKPOINT_CUSTOM_MODEL_MESSAGE],
    [
      'pickle weights',
      { ...checkpoint, format: 'PickleTensor' },
      NON_SAFETENSOR_CUSTOM_MODEL_MESSAGE,
    ],
  ])('refuses %s', (_, resolved, message) => {
    expect(customModelRefusal(133005, resolved)).toBe(message);
  });

  it('refuses a blocked model by the AIR or by the model the version belongs to', () => {
    expect(customModelRefusal(53761, undefined)).toBe(BLOCKED_CUSTOM_MODEL_MESSAGE);
    expect(customModelRefusal(1, { ...checkpoint, modelId: 53761 })).toBe(
      BLOCKED_CUSTOM_MODEL_MESSAGE
    );
  });
});
