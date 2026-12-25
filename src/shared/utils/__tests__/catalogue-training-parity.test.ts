import { describe, expect, it } from 'vitest';
import { trainingModelInfo } from '~/utils/training';
import { MODEL_CARDS } from '../../../../apps/training-studio/src/lib/data/trainingModels';
import { catalogue } from '../../../../packages/civitai-shared/src/basemodel2';
import { data } from '../../../../packages/civitai-shared/src/catalogue/explicit/data';

// Training rows follow what the trainers offer (the in-app trainer and the Training Studio).
describe('training support follows the trainers', () => {
  const offers = [
    ...Object.values(trainingModelInfo)
      .filter((v) => !v.disabled)
      .map((v) => ({ baseModel: v.baseModel as string, ecosystem: v.aiToolkit?.ecosystem })),
    ...MODEL_CARDS.filter((c) => !c.retired).flatMap((c) =>
      c.versions.map((v) => ({
        baseModel: v.baseModel,
        ecosystem: v.engine ? undefined : v.ecosystem,
      }))
    ),
  ];
  const offered = new Set(offers.map((o) => o.baseModel));

  it('a base model trains LoRAs exactly when a trainer offers it', () => {
    const mismatches = data.baseModel
      .filter((b) => catalogue.isSupported(b.id, 'training', 'LORA') !== offered.has(b.key))
      .map(
        (b) =>
          `${b.key}: trainers ${offered.has(b.key)}, catalogue ${catalogue.isSupported(
            b.id,
            'training',
            'LORA'
          )}`
      );
    expect(mismatches).toEqual([]);
    // Its family trains; no trainer offers it.
    expect(offered.has('SDXL Lightning')).toBe(false);
    expect(offered.has('LTXV2')).toBe(true);
    // Offered by the Training Studio only.
    expect(offered.has('Flux.3 Klein-base')).toBe(true);
  });

  it('every ecosystem a trainer sends finds its base model by training AIR', () => {
    const byKey = new Map(data.baseModel.map((b) => [b.key, b.id]));
    const misses = offers
      .filter((o) => o.ecosystem)
      .filter(
        (o) => !catalogue.trainingAirs(byKey.get(o.baseModel)!).includes(o.ecosystem!.toLowerCase())
      )
      .map((o) => `${o.baseModel} (${o.ecosystem})`);
    expect(misses).toEqual([]);
  });
});
