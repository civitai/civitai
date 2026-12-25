import { describe, expect, it } from 'vitest';
import {
  CatalogueReader,
  generationSupportSettingsSchema,
  withoutGenerationDefaults,
} from '../model';
import { data } from '../data';
import { catalogue } from '../../../basemodel2';

const byName = (name: string) => data.baseModel.find((b) => b.key === name)!;

describe('media types', () => {
  it("a base model with several media types takes the media item's own", () => {
    const grok = byName('Grok').id;
    expect(catalogue.mediaTypes(grok)).toEqual(['image', 'video']);
    expect(catalogue.mediaType(grok, 'video')).toBe('video');
    expect(catalogue.mediaType(grok, 'image')).toBe('image');
    expect(catalogue.mediaType(byName('SDXL 1.0').id, 'video')).toBe('image');
  });
});

describe('generation settings', () => {
  // Fail-closed defaults: docs/basemodel-catalogue-design.md (generation row settings).
  it('writes only the flags that differ from their defaults, and reads them back the same', () => {
    const full = generationSupportSettingsSchema.parse({
      defaultVersionId: null,
      modelLocked: false,
    });
    const written = withoutGenerationDefaults(full);
    expect(written).toEqual({ defaultVersionId: null, modelLocked: false });
    expect(generationSupportSettingsSchema.parse(written)).toEqual(full);
    const flipped = { ...full, modelLocked: true, apiOnly: true, experimental: true };
    expect(withoutGenerationDefaults(flipped)).toEqual({
      defaultVersionId: null,
      apiOnly: true,
      experimental: true,
    });
  });
});

describe('sampling', () => {
  // Anima's turbo samples as its few-step build does (design doc, decision 5).
  it("a LoRA naming a sampling mode samples a checkpoint as that mode's build", () => {
    const anima = byName('Anima');
    const turbo = byName('Anima Turbo');
    expect(data.baseModelSamplingMode).toContainEqual({
      baseModelId: anima.id,
      mode: 'turbo',
      buildId: turbo.id,
    });
    const steps = { min: 4, max: 12, default: 8 };
    const reader = new CatalogueReader({
      ...data,
      version: [
        { id: 1, baseModel: 'Anima', modelType: 'Checkpoint', settings: null },
        { id: 2, baseModel: 'Anima', modelType: 'LORA', settings: { samplingMode: 'turbo' } },
        {
          id: 3,
          baseModel: 'Anima',
          modelType: 'LORA',
          settings: { samplingMode: 'turbo', sampling: { steps } },
        },
        { id: 4, baseModel: 'Anima', modelType: 'LORA', settings: { samplingMode: 'lightning' } },
      ],
    });
    expect(reader.samplingFor(1)).toEqual(catalogue.sampling(anima.id));
    expect(reader.samplingFor(1, [2])).toEqual(catalogue.sampling(turbo.id));
    expect(reader.samplingFor(1, [3])).toEqual({ ...catalogue.sampling(turbo.id), steps });
    // A mode Anima has no row for changes nothing; with two, the first given wins.
    expect(reader.samplingFor(1, [4])).toEqual(catalogue.sampling(anima.id));
    expect(reader.samplingFor(1, [3, 2])).toEqual({ ...catalogue.sampling(turbo.id), steps });
    expect(catalogue.sampling(turbo.id)).not.toEqual(catalogue.sampling(anima.id));
  });
});
