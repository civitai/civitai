import { describe, expect, it } from 'vitest';
import {
  resourcesToImageMetadataResources,
  withImageMetadata,
} from '~/server/services/orchestrator/step-image-metadata';

describe('withImageMetadata', () => {
  it.each(['imageGen', 'imageFaceFix', 'imageUpscaler'])('tags an %s step', (type) => {
    expect(withImageMetadata({ engine: 'fal', model: 'flux3' }, type, 'meta')).toEqual({
      engine: 'fal',
      model: 'flux3',
      imageMetadata: 'meta',
    });
  });

  // Flux 3 Max's orchestrator input rejects the unknown imageMetadata member.
  it.each(['videoGen', 'soniloAudioGen'])('leaves a %s step untagged', (type) => {
    const input = { engine: 'flux', version: 'v3.0-max', operation: 'textToVideo' };

    expect(withImageMetadata(input, type, 'meta')).toEqual(input);
  });
});

describe('resourcesToImageMetadataResources', () => {
  it('drops raw-AIR training epochs, whose negative ids have no model version', () => {
    expect(resourcesToImageMetadataResources([{ id: -3, strength: 1 }, { id: 7 }])).toEqual([
      { modelVersionId: 7 },
    ]);
  });

  it('reads the version id and type from a form resource or from extracted metadata', () => {
    expect(
      resourcesToImageMetadataResources([
        { id: 1, strength: 0.8, model: { type: 'LORA' } },
        { modelVersionId: 2, type: 'Checkpoint' },
      ])
    ).toEqual([
      { modelVersionId: 1, strength: 0.8, type: 'LORA' },
      { modelVersionId: 2, type: 'Checkpoint' },
    ]);
  });
});
