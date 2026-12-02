import { describe, expect, it } from 'vitest';
import { resolveWorkflow } from '../legacy-metadata-mapper';

// Stored metadata names a base model, or an older ecosystem key; either picks the same workflow.
describe('the workflow stored metadata resolves to', () => {
  it('refines img2img by what the base model offers', () => {
    expect(resolveWorkflow(undefined, { process: 'img2img' } as never, 'SDXL 1.0', 1)).toBe(
      'img2img'
    );
    expect(resolveWorkflow(undefined, { process: 'img2img' } as never, 'SDXL', 1)).toBe('img2img');
    expect(resolveWorkflow(undefined, { process: 'img2img' } as never, 'Qwen', 1)).toBe(
      'img2img:edit'
    );
  });

  it('crosses to video for a base model that only makes video', () => {
    expect(
      resolveWorkflow(undefined, { process: 'txt2img' } as never, 'Wan Video 2.5 T2V', 0)
    ).toBe('txt2vid');
    expect(resolveWorkflow(undefined, { process: 'txt2img' } as never, 'WanVideo-25-T2V', 0)).toBe(
      'txt2vid'
    );
  });
});
