import { describe, expect, it } from 'vitest';
import { detectUpscalerArchitecture } from '~/utils/upscaler-architecture';
import layouts from './fixtures/upscaler-tensor-names.json';

// Fixture: each network's reference tensor names, labelled with what spandrel 0.4.2 detects.
describe('detectUpscalerArchitecture', () => {
  it.each(Object.entries(layouts))(
    'names %s as spandrel does',
    (_network, { architecture, names }) => {
      expect(detectUpscalerArchitecture(names)).toBe(architecture);
    }
  );

  it('reads through the prefix a wrapped network saves every name under', () => {
    expect(detectUpscalerArchitecture(layouts.ESRGAN.names.map((name) => `module.${name}`))).toBe(
      'ESRGAN'
    );
  });

  it('names nothing for a diffusion checkpoint', () => {
    expect(
      detectUpscalerArchitecture([
        'model.diffusion_model.input_blocks.0.0.weight',
        'first_stage_model.decoder.conv_in.weight',
      ])
    ).toBeNull();
  });
});
