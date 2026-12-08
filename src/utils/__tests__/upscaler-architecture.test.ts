import { describe, expect, it } from 'vitest';
import { describeUpscaler } from '~/utils/upscaler-architecture';
import networks from './fixtures/upscaler-tensors.json';

const tensorsOf = ({ tensors }: { tensors: Record<string, number[]> }) =>
  Object.entries(tensors).map(([name, shape]) => ({ name, shape }));

// Fixture: each network's reference tensors, labelled with what spandrel 0.4.2 loads them as.
describe('describeUpscaler', () => {
  it.each(Object.entries(networks))('describes %s as spandrel loads it', (_network, network) => {
    const { architecture, scale } = network;
    expect(describeUpscaler(tensorsOf(network))).toEqual(
      architecture ? { architecture, scale: scale ?? undefined } : null
    );
  });

  it('reads through the prefix a wrapped network saves every name under', () => {
    const wrapped = tensorsOf(networks['ESRGAN x4']).map((tensor) => ({
      ...tensor,
      name: `module.${tensor.name}`,
    }));
    expect(describeUpscaler(wrapped)).toEqual({ architecture: 'ESRGAN', scale: 4 });
  });

  it('describes nothing for a diffusion checkpoint', () => {
    expect(
      describeUpscaler([
        { name: 'model.diffusion_model.input_blocks.0.0.weight', shape: [320, 4, 3, 3] },
        { name: 'first_stage_model.decoder.conv_in.weight', shape: [512, 4, 3, 3] },
      ])
    ).toBeNull();
  });
});
