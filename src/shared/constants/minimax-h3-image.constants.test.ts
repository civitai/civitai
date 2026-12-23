import { describe, expect, it } from 'vitest';
import { ModelType } from '~/shared/utils/prisma/enums';
import {
  getAddonLevel,
  getBaseModelAttribution,
  getBaseModelSelectData,
  getGenerationSettings,
  getSelectableBaseModels,
  isSupported,
} from '@civitai/shared/basemodel2';
import { minimaxH3ImageVersionId } from '~/shared/form-graph/generation/image/minimax-h3-image.graph';

describe('MiniMax H3 Image base model', () => {
  const NAME = 'MiniMax H3 Image';

  it('is offered in the model upload base-model pickers and filters', () => {
    expect(getSelectableBaseModels(false).map((b) => b.key)).toContain(NAME);
    const options = getBaseModelSelectData().flatMap((g) => g.items.map((i) => i.value));
    expect(options).toContain(NAME);
  });

  it('trains LoRAs only', () => {
    expect(isSupported(NAME, 'training', ModelType.LORA)).toBe(true);
    expect(isSupported(NAME, 'training', ModelType.Checkpoint)).toBe(false);
  });

  it('generates with its own checkpoints and LoRAs, but not H3 video LoRAs', () => {
    expect(isSupported(NAME, 'generation', ModelType.Checkpoint)).toBe(true);
    expect(isSupported(NAME, 'generation', ModelType.LORA)).toBe(true);
    expect(getAddonLevel(NAME, 'MiniMax H3', ModelType.LORA)).toBeNull();
  });

  // Licence section IV.2: the exact string, which the base model's own label is not.
  it('names MiniMax-H3-Image in the generator', () => {
    expect(getBaseModelAttribution(NAME)).toBe('MiniMax-H3-Image');
  });

  // The graph's locked model and the generation default must name the same version, or the
  // generator opens on one model and submits another.
  it('opens the generator on the H3 Image version', () => {
    expect(minimaxH3ImageVersionId).toBeGreaterThan(0);
    expect(getGenerationSettings(NAME)?.defaultVersionId).toBe(minimaxH3ImageVersionId);
  });
});
