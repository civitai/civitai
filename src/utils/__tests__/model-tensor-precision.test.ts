import { describe, expect, it } from 'vitest';
import {
  analyzeModelTensors,
  getWeightPrecision,
  isTransientTensorReadError,
  ModelFileFetchError,
  storesTensorSummary,
  type ModelTensorInfo,
} from '~/utils/model-tensor-metadata';
import networks from './fixtures/upscaler-tensors.json';

const tensor = (name: string, dtype: string, sizeBytes: number): ModelTensorInfo => ({
  name,
  dtype,
  sizeBytes,
  shape: [sizeBytes],
});

// Generation pricing applies the same rule (civitai-orchestration#771); these are its cases.
describe('getWeightPrecision', () => {
  it.each([
    ['BF16', 'F32', 'bf16'],
    ['F8_E4M3', 'BF16', 'fp8'],
    ['I8', 'BF16', 'int8'],
    ['U8', 'F8_E4M3', null],
  ])('a file mostly in %s next to %s is %s', (dtype, otherDtype, expected) => {
    expect(
      getWeightPrecision([
        tensor('blocks.0.scale', otherDtype, 100),
        tensor('blocks.0.weight', dtype, 900),
      ])
    ).toBe(expected);
  });

  it('goes by bytes, not by how many tensors have the dtype', () => {
    expect(
      getWeightPrecision([
        tensor('blocks.0.norm', 'F32', 10),
        tensor('blocks.1.norm', 'F32', 10),
        tensor('blocks.2.norm', 'F32', 10),
        tensor('blocks.0.weight', 'BF16', 900),
      ])
    ).toBe('bf16');
  });

  it('judges an all-in-one checkpoint by its diffusion model alone', () => {
    expect(
      getWeightPrecision([
        tensor('model.diffusion_model.blocks.0.weight', 'I8', 6_000),
        tensor('text_encoders.qwen.layers.0.weight', 'BF16', 16_000),
      ])
    ).toBe('int8');
  });

  it('gives a GGUF file no precision, even an unquantised one', () => {
    const tensors = [tensor('blk.0.attn_q.weight', 'F16', 1_000)];
    expect(analyzeModelTensors('SafeTensor', tensors).precision).toBe('fp16');
    expect(analyzeModelTensors('GGUF', tensors).precision).toBeNull();
  });
});

describe('analyzeModelTensors', () => {
  it('describes the upscaler network a file holds, and leaves other files without one', () => {
    const esrgan = Object.entries(networks['ESRGAN x4'].tensors).map(
      ([name, shape]): ModelTensorInfo => ({ name, shape, dtype: 'F32', sizeBytes: 4 })
    );
    expect(analyzeModelTensors('SafeTensor', esrgan)).toMatchObject({
      upscalerArchitecture: 'ESRGAN',
      upscalerScale: 4,
    });

    const checkpoint = analyzeModelTensors('SafeTensor', [
      tensor('model.diffusion_model.w', 'BF16', 64),
    ]);
    expect(checkpoint).not.toHaveProperty('upscalerArchitecture');
    expect(checkpoint).not.toHaveProperty('upscalerScale');
  });
});

describe('isTransientTensorReadError', () => {
  it.each([
    ['a host 503', new ModelFileFetchError('range: 503', 503), true],
    ['a host 429', new ModelFileFetchError('range: 429', 429), true],
    ['a short read', new ModelFileFetchError('shorter than expected'), true],
    ['a network failure', new TypeError('fetch failed'), true],
    ['a timeout', new DOMException('timed out', 'TimeoutError'), true],
    ['a file that is gone', new ModelFileFetchError('range: 404', 404), false],
    ['a bad header', new Error('File is not a GGUF model'), false],
    ['malformed header JSON', new SyntaxError('Unexpected token'), false],
  ])('%s → %s', (_case, error, expected) => {
    expect(isTransientTensorReadError(error)).toBe(expected);
  });
});

// The pricing scope: generation pricing reads precision from checkpoint, diffusionmodel and unet
// AIRs, and the architecture from upscaler AIRs.
describe('storesTensorSummary', () => {
  it.each([
    ['a checkpoint model file', 'Checkpoint', 'Model', 'SafeTensor', true],
    ['a pruned checkpoint', 'Checkpoint', 'Pruned Model', 'SafeTensor', true],
    ['a UNet on any model type', 'LORA', 'UNet', 'SafeTensor', true],
    ['a diffusion model on any model type', 'LORA', 'Diffusion Model', 'SafeTensor', true],
    ['a LoRA', 'LORA', 'Model', 'SafeTensor', false],
    ['a checkpoint VAE', 'Checkpoint', 'VAE', 'SafeTensor', false],
    ['a GGUF checkpoint', 'Checkpoint', 'Model', 'GGUF', false],
    ['an upscaler model file', 'Upscaler', 'Model', 'SafeTensor', true],
    ['an upscaler in a pickle file', 'Upscaler', 'Model', null, false],
    ['an upscaler config', 'Upscaler', 'Config', 'SafeTensor', false],
  ] as const)('%s: %s', (_case, modelType, fileType, format, expected) => {
    expect(storesTensorSummary({ modelType, fileType, format })).toBe(expected);
  });
});
