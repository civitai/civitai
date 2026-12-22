import { describe, expect, it } from 'vitest';
import { outputDimensionsFromParams } from '~/shared/orchestrator/output-dimensions';
import { WorkflowData } from '~/shared/orchestrator/workflow-data';

// The rule that sizes an output from the request's params. The server sizes listed outputs with it
// and the queue card sizes the tiles it reserves for unlisted ones with it, so both pin the same
// literal sizes here.

describe('outputDimensionsFromParams', () => {
  it('reads the requested size', () => {
    expect(outputDimensionsFromParams({ width: 832, height: 1216 })).toEqual({
      width: 832,
      height: 1216,
    });
  });

  it('prefers the upscaled size, then the per-image target size, over the requested size', () => {
    const params = {
      width: 832,
      height: 1216,
      targetDimensions: [
        { width: 1000, height: 1500 },
        { width: 1100, height: 1600 },
      ],
    };
    expect(outputDimensionsFromParams(params, { index: 1 })).toEqual({ width: 1100, height: 1600 });
    // An index with no entry falls back to the first.
    expect(outputDimensionsFromParams(params, { index: 5 })).toEqual({ width: 1000, height: 1500 });
    expect(
      outputDimensionsFromParams({ ...params, upscaleWidth: 1248, upscaleHeight: 1824 })
    ).toEqual({ width: 1248, height: 1824 });
  });

  it('skips a stage that gives only one side', () => {
    expect(outputDimensionsFromParams({ upscaleWidth: 1248, width: 832, height: 1216 })).toEqual({
      width: 832,
      height: 1216,
    });
  });

  it('sizes an aspect ratio object by its own size', () => {
    expect(
      outputDimensionsFromParams({ aspectRatio: { value: '16:9', width: 1344, height: 768 } })
    ).toEqual({ width: 1344, height: 768 });
  });

  it('scales a "w:h" ratio so its larger side is 512', () => {
    expect(outputDimensionsFromParams({ aspectRatio: '16:9' })).toEqual({
      width: 512,
      height: 288,
    });
    expect(outputDimensionsFromParams({ aspectRatio: '2:3' })).toEqual({ width: 341, height: 512 });
  });

  it("falls back to the step input's aspect ratio, then the source image's size", () => {
    expect(outputDimensionsFromParams({}, { stepInput: { aspectRatio: '9:16' } })).toEqual({
      width: 288,
      height: 512,
    });
    expect(outputDimensionsFromParams({ images: [{ width: 640, height: 960 }] })).toEqual({
      width: 640,
      height: 960,
    });
    expect(outputDimensionsFromParams({ sourceImage: { width: 700, height: 500 } })).toEqual({
      width: 700,
      height: 500,
    });
  });

  it('gives nothing when the params carry no size', () => {
    expect(outputDimensionsFromParams({ prompt: 'a lighthouse', quantity: 4 })).toBeUndefined();
    expect(outputDimensionsFromParams({ aspectRatio: 'square' })).toBeUndefined();
  });
});

function workflow(params: Record<string, unknown>, stepParams?: Record<string, unknown>) {
  return new WorkflowData(
    {
      id: 'wf-1',
      status: 'scheduled',
      createdAt: '2026-12-08T20:47:51.663Z',
      transactions: [],
      tags: [],
      metadata: { params: { workflow: 'txt2img', ...params } },
      steps: [
        {
          $type: 'textToImage',
          name: '$0',
          status: 'scheduled',
          metadata: stepParams ? { params: stepParams } : {},
          output: [],
        },
      ],
    } as never,
    { domain: { green: false } } as never
  );
}

describe('expectedOutputAspectAt', () => {
  it("is the params' width over height, on the workflow and on its step", () => {
    const wf = workflow({ width: 832, height: 1216 });
    expect(wf.expectedOutputAspectAt(0)).toBeCloseTo(832 / 1216, 10);
    expect(wf.steps[0].expectedOutputAspectAt(0)).toBeCloseTo(832 / 1216, 10);
  });

  it("a step whose own params carry no size takes the workflow's, as the server does", () => {
    // The server sizes every step's outputs from { ...workflow params, ...step params }, so a
    // non-partial step (img2img:upscale's copied source params) still reaches the workflow's size.
    const wf = workflow({ width: 832, height: 1216 }, { prompt: 'a lighthouse' });
    expect(wf.steps[0].expectedOutputAspectAt(0)).toBeCloseTo(832 / 1216, 10);
  });

  it("reads a step's own size over the workflow's", () => {
    const wf = workflow({ width: 832, height: 1216 }, { width: 1024, height: 1024 });
    expect(wf.steps[0].expectedOutputAspectAt(0)).toBe(1);
  });

  it("reads each output's own entry of a per-image target size", () => {
    const wf = workflow({
      targetDimensions: [
        { width: 1024, height: 1024 },
        { width: 832, height: 1216 },
      ],
    });
    expect(wf.expectedOutputAspectAt(0)).toBe(1);
    expect(wf.expectedOutputAspectAt(1)).toBeCloseTo(832 / 1216, 10);
    expect(wf.steps[0].expectedOutputAspectAt(1)).toBeCloseTo(832 / 1216, 10);
    // An index with no entry takes the first, as the server does.
    expect(wf.expectedOutputAspectAt(2)).toBe(1);
  });

  it('is undefined for a size that gives no usable ratio', () => {
    expect(workflow({ width: 'auto', height: 1216 }).expectedOutputAspectAt(0)).toBeUndefined();
    expect(workflow({ width: -832, height: 1216 }).expectedOutputAspectAt(0)).toBeUndefined();
    expect(workflow({ width: 832, height: 0 }).expectedOutputAspectAt(0)).toBeUndefined();
    expect(
      workflow({ width: 832, height: 1216 }).steps[0].expectedOutputAspectAt(0)
    ).toBeGreaterThan(0);
    expect(
      workflow({ width: 'auto', height: 1216 }).steps[0].expectedOutputAspectAt(0)
    ).toBeUndefined();
  });

  it('is undefined when the params carry no size', () => {
    expect(workflow({ prompt: 'a lighthouse' }).expectedOutputAspectAt(0)).toBeUndefined();
  });
});
