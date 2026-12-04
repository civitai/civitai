import { describe, expect, it } from 'vitest';
import { trainingStepModelRefusal } from '~/server/services/blocks/block-training-model-check';

const status = { available: true };
const step = (fields: {
  engine: string;
  ecosystem?: string;
  modelVariant?: string;
  model?: string;
}) => ({
  engine: [fields.engine],
  ecosystem: fields.ecosystem ? [fields.ecosystem] : [],
  modelVariant: fields.modelVariant ? [fields.modelVariant] : [],
  model: fields.model ? [fields.model] : [],
});

describe('trainingStepModelRefusal', () => {
  it('lets an SDXL ai-toolkit step with no base AIR run, though a Studio-only SDXL base is disabled', () => {
    expect(
      trainingStepModelRefusal([step({ engine: 'ai-toolkit', ecosystem: 'sdxl' })], status)
    ).toBeNull();
  });

  it('refuses the Studio-only NoobAI checkpoints by AIR', () => {
    for (const model of [
      'urn:air:sdxl:checkpoint:civitai:833294@1116447',
      'urn:air:sdxl:checkpoint:civitai:833294@1190596',
    ]) {
      expect(
        trainingStepModelRefusal([step({ engine: 'ai-toolkit', ecosystem: 'sdxl', model })], status)
      ).toMatch(/NoobAI .* is not available for training/);
      expect(trainingStepModelRefusal([step({ engine: 'kohya', model })], status)).toMatch(
        /is not available for training/
      );
    }
  });

  it('still refuses an ecosystem whose every entry is disabled', () => {
    expect(
      trainingStepModelRefusal(
        [step({ engine: 'ai-toolkit', ecosystem: 'mossImage', modelVariant: 'base' })],
        status
      )
    ).toMatch(/not available for training/);
  });
});
