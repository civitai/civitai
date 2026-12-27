import { describe, expect, it } from 'vitest';
import { baseModelKeys, filterCompatibleResources, isSupported } from '@civitai/shared/basemodel2';
import { ModelType } from '~/shared/utils/prisma/enums';

/**
 * "Does this base model generate this model TYPE" is answered in two places, and they once
 * disagreed. `isSupported(key, 'generation', type)` is what `isGenerationEligible` — so
 * `canGenerate`, so the picker — is built on. `filterCompatibleResources` asks the add-on level,
 * which once answered 'full' for ANY same-family pair before it looked at the model types.
 *
 * Measured: Chroma's endpoint has no `embeddings` field, so TextualInversion came off its model
 * types. `canGenerate` went false as intended, while the resource filter kept letting a Chroma TI
 * through — a selection the form refused on output and nothing could clear.
 *
 * This pins that the filter keeps refusing what eligibility refuses, for every base model and every
 * type, rather than for the one that was noticed.
 */
describe('the two generation type-support derivations agree', () => {
  const ADDON_TYPES = [
    ModelType.LORA,
    ModelType.DoRA,
    ModelType.LoCon,
    ModelType.VAE,
    ModelType.TextualInversion,
  ];

  it('a type the base model does not generate is never kept by the resource filter', () => {
    const offenders: string[] = [];
    let ineligiblePairsSeen = 0;
    for (const key of baseModelKeys) {
      for (const type of ADDON_TYPES) {
        if (isSupported(key, 'generation', type)) continue;
        ineligiblePairsSeen++;
        const kept = filterCompatibleResources(key, [{ id: 1, baseModel: key, model: { type } }]);
        if (kept.length > 0) offenders.push(`${key}/${type}`);
      }
    }
    // The loop has to actually reach something, or this asserts nothing.
    expect(ineligiblePairsSeen).toBeGreaterThan(0);
    expect(
      offenders,
      'these base model/type pairs are ineligible for generation — canGenerate is false — yet the ' +
        'resource filter keeps them, which is the state that leaves an unclearable selection in the form'
    ).toEqual([]);
  });

  // The negative control: the guard above is worthless if nothing is ever ineligible.
  it('there is something for it to catch', () => {
    expect(isSupported('Chroma', 'generation', ModelType.TextualInversion)).toBe(false);
    expect(isSupported('Chroma', 'generation', ModelType.LORA)).toBe(true);
  });
});
