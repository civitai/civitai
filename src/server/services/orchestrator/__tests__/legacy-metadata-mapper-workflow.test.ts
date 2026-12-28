import { describe, expect, it } from 'vitest';
import { inferBaseModel, resolveWorkflow } from '../legacy-metadata-mapper';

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

// Params written since the base model selection carry the previous release's ecosystem key too, and
// several base models share one: the base model must win, or an SDXL Lightning remix lands on SDXL 1.0.
describe('the selection stored metadata resolves to', () => {
  it('is the base model, not the ecosystem key written beside it', () => {
    expect(inferBaseModel({ baseModel: 'SDXL Lightning', ecosystem: 'SDXL' } as never, [])).toBe(
      'SDXL Lightning'
    );
  });

  it('is the ecosystem key where the legacy baseModel field holds no base model', () => {
    expect(inferBaseModel({ baseModel: 'SDXL', ecosystem: 'Pony' } as never, [])).toBe('Pony');
  });
});
