import { describe, expect, it } from 'vitest';
import { getLoraSamplingMode } from '~/shared/utils/lora-sampling-mode';

const band = { steps: { min: 4, max: 8, default: 8 }, cfgScale: { min: 1, max: 1, default: 1 } };

describe('getLoraSamplingMode', () => {
  it('reads the sampling mode and its own band', () => {
    expect(getLoraSamplingMode({ samplingMode: 'turbo', sampling: band })).toEqual({
      mode: 'turbo',
      sampling: band,
    });
    expect(getLoraSamplingMode({ samplingMode: 'lcm' })).toEqual({ mode: 'lcm' });
  });

  it.each([null, undefined, {}, { strength: 1 }, { samplingMode: null }])(
    'reads %s as no sampling mode',
    (settings) => {
      expect(getLoraSamplingMode(settings)).toBeNull();
    }
  );
});
