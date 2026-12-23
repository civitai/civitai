import { describe, expect, it } from 'vitest';
import {
  findIncompatibleEntries,
  isFeaturedResourceCompatible,
  type EntryResourceRow,
} from '~/server/games/daily-challenge/challenge-resource-compat';
import { allBaseModels, getAddonLevel, isSupported } from '@civitai/shared/basemodel2';
import type { ModelType } from '~/shared/utils/prisma/enums';

// A Daily Challenge entry qualifies only if the featured resource can run on the entry's checkpoint.

describe('isFeaturedResourceCompatible', () => {
  it.each([
    ['Krea 2 Turbo', false],
    ['Pony', true],
    ['SDXL 1.0', true],
    ['Illustrious', true],
  ])('a Pony LoRA on a %s checkpoint: %s', (checkpoint, expected) => {
    expect(isFeaturedResourceCompatible(checkpoint, 'Pony', 'LORA')).toBe(expected);
  });

  it('judges a type the rules do not list by model family alone', () => {
    expect(isFeaturedResourceCompatible('Pony', 'SDXL 1.0', 'Controlnet')).toBe(true);
    expect(isFeaturedResourceCompatible('Flux.1 D', 'SD 1.5', 'Hypernetwork')).toBe(false);
  });

  it('passes a base model the table does not know, or the catch-all Other', () => {
    expect(isFeaturedResourceCompatible('Not A Base Model', 'Pony', 'LORA')).toBe(true);
    expect(isFeaturedResourceCompatible('Krea 2 Turbo', 'Not A Base Model', 'LORA')).toBe(true);
    expect(isFeaturedResourceCompatible('Other', 'Pony', 'LORA')).toBe(true);
  });

  // For the types fit rows are written for, the helper is getAddonLevel without its on-site gates.
  // Wherever both base models generate that type on-site, the two must agree, so a new fit row
  // cannot reach one and not the other. Other types (ControlNet…) deliberately differ.
  it('agrees with getAddonLevel wherever on-site generation is enabled', () => {
    const types: ModelType[] = ['LORA', 'LoCon', 'DoRA', 'TextualInversion', 'VAE', 'Checkpoint'];
    const keys = allBaseModels.map((b) => b.key).filter((k) => k !== 'Other');
    let compared = 0;
    for (const checkpoint of keys) {
      if (!isSupported(checkpoint, 'generation', 'Checkpoint')) continue;
      for (const resource of keys) {
        for (const type of types) {
          if (!isSupported(resource, 'generation', type)) continue;
          const expected = getAddonLevel(checkpoint, resource, type) !== null;
          const actual = isFeaturedResourceCompatible(checkpoint, resource, type);
          expect({ checkpoint, resource, type, actual }).toEqual({
            checkpoint,
            resource,
            type,
            actual: expected,
          });
          compared++;
        }
      }
    }
    // A loop that compares nothing passes. Floor set well below the current count.
    expect(compared).toBeGreaterThan(1000);
  });

  it('judges a pair whose target does not generate on-site by fit alone', () => {
    expect(isSupported('Krea 3', 'generation', 'LORA')).toBe(false);
    expect(isFeaturedResourceCompatible('Krea 3', 'Krea 3', 'LORA')).toBe(true);
  });
});

describe('findIncompatibleEntries', () => {
  const lora = (imageId: number): EntryResourceRow => ({
    imageId,
    baseModel: 'Pony',
    type: 'LORA',
    isFeatured: true,
  });
  const checkpoint = (imageId: number, baseModel: string): EntryResourceRow => ({
    imageId,
    baseModel,
    type: 'Checkpoint',
    isFeatured: false,
  });

  it('flags only the image whose checkpoint cannot run the featured resource', () => {
    const rows = [lora(1), checkpoint(1, 'Krea 2 Turbo'), lora(2), checkpoint(2, 'SDXL 1.0')];
    expect([...findIncompatibleEntries(rows)]).toEqual([1]);
  });

  it('passes when any one of several checkpoints is compatible', () => {
    const rows = [lora(1), checkpoint(1, 'Krea 2 Turbo'), checkpoint(1, 'Pony')];
    expect(findIncompatibleEntries(rows).size).toBe(0);
  });

  it('passes when any one of several featured versions is compatible', () => {
    const rows = [
      lora(1),
      { imageId: 1, baseModel: 'Krea 2', type: 'LORA' as const, isFeatured: true },
      checkpoint(1, 'Krea 2 Turbo'),
    ];
    expect(findIncompatibleEntries(rows).size).toBe(0);
  });

  it('passes an image with no detected checkpoint', () => {
    expect(findIncompatibleEntries([lora(1)]).size).toBe(0);
  });

  it('passes when the featured resource is itself the checkpoint', () => {
    const rows = [
      { imageId: 1, baseModel: 'Pony', type: 'Checkpoint' as const, isFeatured: true },
      checkpoint(1, 'Krea 2 Turbo'),
    ];
    expect(findIncompatibleEntries(rows).size).toBe(0);
  });
});
