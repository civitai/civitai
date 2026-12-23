import { describe, expect, it } from 'vitest';
import {
  canAuction,
  catalogue,
  disabledBaseModelKeys,
  getAddonOptions,
  getBaseModel,
  getFitLevel,
  getGeneratingBaseModels,
  getSamplingModes,
} from '..';

describe('generation', () => {
  it('a 3D base model generates model3d, not image', () => {
    expect(getGeneratingBaseModels('model3d')).toContain('Tripo');
    expect(getGeneratingBaseModels('image')).not.toContain('Tripo');
  });

  // Generation refuses an add-on whose own base model doesn't generate its type.
  it('a checkpoint offers no add-on base model that does not generate the type', () => {
    expect(getFitLevel('Pony V7', 'AuraFlow', 'LORA')).toBe('partial');
    const lora = getAddonOptions('Pony V7').find((o) => o.type === 'LORA');
    expect([...(lora?.full ?? []), ...(lora?.partial ?? [])]).not.toContain('AuraFlow');
  });

  // Anima and Fibo 2.0's turbo LoRAs sample as their Turbo checkpoint does (design doc, decision 5).
  it('the turbo mode samples as its build, and a Turbo build offers no mode', () => {
    const turbo = (key: string) => getSamplingModes(key).find((m) => m.mode === 'turbo');
    expect(turbo('Anima')?.sampling).toEqual(catalogue.sampling(getBaseModel('Anima Turbo')!.id));
    expect(turbo('Anima Turbo')).toBeUndefined();
    expect(turbo('No Such Model')).toBeUndefined();
  });
});

describe('auctions', () => {
  it('a disabled base model takes no bids', () => {
    expect(disabledBaseModelKeys.length).toBeGreaterThan(0);
    expect(disabledBaseModelKeys.filter((k) => canAuction(k))).toEqual([]);
    expect(canAuction('SDXL 1.0')).toBe(true);
    expect(canAuction(undefined)).toBe(false);
  });
});
