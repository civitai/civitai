import { describe, expect, it } from 'vitest';

import { WorkflowData } from '~/shared/orchestrator/workflow-data';

const image = () => ({
  type: 'image' as const,
  id: `blob-${Math.random()}`,
  url: 'https://x/1.jpeg',
  available: true,
});

const step = (
  $type: string,
  status: string,
  options: { suppressOutput?: boolean; output?: unknown[] } = {}
) => ({
  $type,
  name: `${$type}-${status}`,
  status,
  metadata: options.suppressOutput ? { suppressOutput: true } : {},
  output: options.output ?? [image()],
});

const workflow = (steps: Array<Record<string, unknown>>) =>
  new WorkflowData({ id: 'wf-1', allowMatureContent: true, metadata: {}, steps } as any, {
    domain: { green: false } as any,
  });

const preprocess = (status = 'succeeded') =>
  step('preprocessImage', status, { suppressOutput: true });

describe('StepData.suppressOutput', () => {
  it('hides an intermediate step while the run succeeds', () => {
    const wf = workflow([preprocess(), step('imageGen', 'succeeded')]);
    expect(wf.steps[0].suppressOutput).toBe(true);
    expect(wf.succeededOutput).toHaveLength(1);
  });

  it('hides it while the next step is still running', () => {
    const wf = workflow([preprocess(), step('imageGen', 'processing', { output: [] })]);
    expect(wf.steps[0].suppressOutput).toBe(true);
  });

  it.each(['failed', 'expired', 'canceled'])(
    'shows a succeeded intermediate step once a later step is %s',
    (status) => {
      const wf = workflow([preprocess(), step('imageGen', status, { output: [] })]);
      expect(wf.steps[0].suppressOutput).toBe(false);
      expect(wf.succeededOutput).toHaveLength(1);
    }
  );

  it('keeps hiding an intermediate step that itself failed or produced nothing', () => {
    expect(
      workflow([preprocess('failed'), step('imageGen', 'canceled', { output: [] })]).steps[0]
        .suppressOutput
    ).toBe(true);
    expect(
      workflow([
        step('chatCompletion', 'succeeded', { suppressOutput: true, output: [] }),
        step('aceStepAudio', 'failed', { output: [] }),
      ]).steps[0].suppressOutput
    ).toBe(true);
  });

  // A hires run counted its hidden upscales: quantity 4 read "12 images" (hq:generator_queue_count_7d9d).
  it('leaves hidden steps out of the queue counts and blocks', () => {
    const pending = () => ({ ...image(), available: false });
    const blocked = { ...image(), available: false, blockedReason: 'NSFWLevel' };
    const wf = workflow([
      step('imageGen', 'succeeded', { output: [image(), image()] }),
      step('imageUpscaler', 'succeeded', { suppressOutput: true, output: [blocked] }),
      step('imageGen', 'succeeded'),
      step('imageUpscaler', 'processing', { suppressOutput: true, output: [pending()] }),
      step('imageGen', 'processing', { output: [pending()] }),
    ]);
    expect(wf.outputCount).toBe(4);
    expect(wf.completedCount).toBe(3);
    expect(wf.processingCount).toBe(1);
    expect(wf.blockedReasons).toEqual([]);
  });

  it('only looks at LATER steps', () => {
    const wf = workflow([
      step('imageGen', 'failed', { output: [] }),
      step('model3DPreview', 'succeeded', { suppressOutput: true }),
    ]);
    expect(wf.steps[1].suppressOutput).toBe(true);
  });
});

describe('StepData.failedWithoutOutput', () => {
  const unavailable = () => ({ ...image(), available: false });
  it.each([
    ['failed with no output', step('seedAudioGen', 'failed', { output: [] }), true],
    ['expired with no output', step('seedAudioGen', 'expired', { output: [] }), true],
    // The output's own slot shows the failure.
    [
      'failed with an output that never landed',
      step('aceStepAudio', 'failed', { output: [unavailable()] }),
      false,
    ],
    ['canceled with no output', step('seedAudioGen', 'canceled', { output: [] }), false],
    ['succeeded with no output', step('seedAudioGen', 'succeeded', { output: [] }), false],
    [
      'a hidden step that failed with no output',
      step('chatCompletion', 'failed', { suppressOutput: true, output: [] }),
      false,
    ],
  ])('%s', (_, failedStep, expected) => {
    const wf = workflow([failedStep]);
    expect(wf.steps[0].failedWithoutOutput).toBe(expected);
    expect(wf.failedWithoutOutput).toBe(expected);
  });
});
