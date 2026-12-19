import { describe, expect, it } from 'vitest';
import { getBaseModelsByTrainingAir, getSurfaceKeyFor } from '@civitai/shared/basemodel2';
import { MODEL_CARDS } from '../../../../../apps/training-studio/src/lib/data/trainingModels';
import { baseModelForTrainedAir } from '../raw-air-seed';

describe("an epoch's AIR segment", () => {
  // Illustrious and Pony train under `sdxl` too; the segment names the SDXL surface.
  it('lands on the default of the surface it names', () => {
    expect(baseModelForTrainedAir('sdxl')).toBe('SDXL 1.0');
  });

  it('else on a base model training under it that generates', () => {
    expect(getSurfaceKeyFor(baseModelForTrainedAir('flux2klein'))).toBe('Flux2Klein');
    // Hunyuan Video trains under `wan` too; the prefix puts the WanVideo surface first.
    expect(getSurfaceKeyFor(baseModelForTrainedAir('wan'))).toBe('WanVideo');
  });

  it('lands nowhere for a segment no generating base model trains under', () => {
    expect(baseModelForTrainedAir('nosuchair')).toBeUndefined();
  });
});

// Training Studio names an epoch's AIR after the ecosystem it trains under, and the handoff finds
// the base model through the catalogue's training rows. Until the two AIR systems are unified, a
// Training Studio ecosystem with no training row in the catalogue cannot be generated with.
describe('Training Studio ecosystems', () => {
  it('each has a training row in the catalogue', () => {
    const missing = MODEL_CARDS.filter((card) => !card.retired)
      .flatMap((card) => card.versions.map((v) => v.ecosystem))
      .filter((ecosystem) => getBaseModelsByTrainingAir(ecosystem).length === 0);
    expect([...new Set(missing)]).toEqual([]);
  });
});
