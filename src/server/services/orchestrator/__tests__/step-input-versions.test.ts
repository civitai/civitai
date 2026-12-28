import { describe, expect, it } from 'vitest';
import { resourceUse } from '../step-input-versions';

// Step inputs as the orchestrator's whatIf reply echoes them back.
const steps = [
  {
    $type: 'imageGen',
    input: {
      engine: 'comfy',
      prompt: 'a cat',
      diffusionModel: 'urn:air:krea2:diffusionmodel:civitai:2735032@3373630+11',
      loras: { 'urn:air:sdxl:lora:civitai:5@500': 0.8 },
      images: ['https://example.com/a.png'],
      textEncoder: 'urn:air:flux2:text_encoders:huggingface:org/repo@main/te.safetensors',
    },
  },
  { $type: 'videoInterpolation', input: { nested: [{ unet: 'urn:air:wan:unet:civitai:7@700' }] } },
  { $type: 'imageGen' },
];

describe('resourceUse', () => {
  it('marks a requested version used when any step input names it, pinned, keyed or nested', () => {
    expect(resourceUse([3373630, 500, 700], steps)).toEqual([
      { id: 3373630, used: true },
      { id: 500, used: true },
      { id: 700, used: true },
    ]);
  });

  it('marks a requested version no step input names as unused', () => {
    expect(resourceUse([3407486, 123], steps)).toEqual([
      { id: 3407486, used: false },
      { id: 123, used: false },
    ]);
  });
});
