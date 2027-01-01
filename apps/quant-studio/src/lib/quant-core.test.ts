import { describe, expect, it } from 'vitest';
import {
  parseVersionInput,
  quantWorkflowBody,
  signalCallbacks,
  toQuantSource,
  workflowToQuant,
  type VersionResponse,
} from './quant-core';

const version = (over: Partial<VersionResponse> = {}, format = 'SafeTensor') =>
  ({
    id: 20,
    name: 'v2.0',
    modelId: 10,
    air: 'urn:air:sdxl:checkpoint:civitai:10@20',
    baseModel: 'SDXL 1.0',
    model: { name: 'Lanternfall XL', type: 'Checkpoint' },
    files: [
      { id: 1, sizeKB: 100, primary: false, metadata: { format: 'GGUF' } },
      { id: 2, sizeKB: 6_000_000, primary: true, metadata: { format } },
    ],
    ...over,
  } as VersionResponse);

describe('toQuantSource', () => {
  it('takes the primary safetensors file of a checkpoint', () => {
    expect(toQuantSource(version())).toMatchObject({
      ok: true,
      source: { fileId: 2, sizeKB: 6_000_000 },
    });
  });

  it.each([
    ['a GGUF file', version({}, 'GGUF')],
    ['a LoRA', version({ model: { name: 'x', type: 'LORA' } })],
    ['a version without an AIR', version({ air: undefined })],
    [
      'a version with no primary file',
      version({
        files: [{ id: 2, sizeKB: 1, primary: false, metadata: { format: 'SafeTensor' } }],
      }),
    ],
  ])('refuses %s', (_label, v) => {
    expect(toQuantSource(v)).toEqual({ ok: false, reason: 'not-quantizable' });
  });
});

describe('quantWorkflowBody', () => {
  it('tags the workflow so My quants and the version list can find it', () => {
    const answer = toQuantSource(version());
    if (!answer.ok) throw new Error('expected a source');
    const body = quantWorkflowBody(answer.source, 'fp8');
    expect(body.tags).toEqual(['quant-studio', 'mv:20']);
    expect(body.steps).toEqual([
      {
        $type: 'modelQuantization',
        input: { model: 'urn:air:sdxl:checkpoint:civitai:10@20', format: 'fp8' },
      },
    ]);
  });

  it('writes the metadata My quants reads back', () => {
    const answer = toQuantSource(version());
    if (!answer.ok) throw new Error('expected a source');
    const body = quantWorkflowBody(answer.source, 'fp8');
    const row = workflowToQuant({ id: 'wf1', metadata: body.metadata, steps: body.steps });
    expect(row).toMatchObject({
      modelVersionId: 20,
      modelId: 10,
      versionName: 'v2.0',
      estimatedSizeKB: 3_060_000,
    });
  });
});

describe('workflowToQuant', () => {
  const workflow = (step: Record<string, unknown>) => ({
    id: 'wf1',
    createdAt: '2026-12-11T00:00:00Z',
    metadata: {
      modelVersionId: 20,
      modelId: 10,
      modelName: 'Lanternfall XL',
      versionName: 'v2.0',
      sourceSizeKB: 1000,
    },
    steps: [{ $type: 'modelQuantization', input: { format: 'nvfp4' }, ...step }],
  });

  it('reads a running step with its progress', () => {
    expect(
      workflowToQuant(workflow({ status: 'processing', estimatedProgressRate: 0.62 }))
    ).toMatchObject({ state: 'running', queued: false, progress: 0.62, blobId: null });
  });

  it('reads a step no worker has picked up as queued, ignoring any estimate it already carries', () => {
    for (const status of ['unassigned', 'preparing', 'scheduled'])
      expect(workflowToQuant(workflow({ status, estimatedProgressRate: 1.4 }))).toMatchObject({
        state: 'running',
        queued: true,
        progress: null,
      });
  });

  it('reads a finished step as ready with its blob and estimated size', () => {
    expect(
      workflowToQuant(
        workflow({ status: 'succeeded', output: { model: { id: 'b1', available: true } } })
      )
    ).toMatchObject({
      state: 'ready',
      blobId: 'b1',
      estimatedSizeKB: 290,
      modelName: 'Lanternfall XL',
    });
  });

  it('reads the real output size of a finished step when the orchestrator reports it', () => {
    expect(
      workflowToQuant(
        workflow({
          status: 'succeeded',
          output: { model: { id: 'b1', available: true, size: 1_865_622_448 } },
        })
      )
    ).toMatchObject({ state: 'ready', sizeKB: 1_865_622_448 / 1024, estimatedSizeKB: 290 });
  });

  it('reads a finished step whose file is gone as expired, with nothing to download', () => {
    expect(
      workflowToQuant(
        workflow({ status: 'succeeded', output: { model: { id: 'b1', available: false } } })
      )
    ).toMatchObject({ state: 'expired', blobId: null });
  });

  it('reads a finished step whose file was blocked as blocked, not expired', () => {
    expect(
      workflowToQuant(
        workflow({
          status: 'succeeded',
          output: { model: { id: 'b1', available: false, blockedReason: 'policy' } },
        })
      )
    ).toMatchObject({ state: 'blocked', blobId: null });
  });

  it.each(['failed', 'canceled', 'expired'])('reads a %s step as failed', (status) => {
    expect(workflowToQuant(workflow({ status }))?.state).toBe('failed');
  });

  it('marks only a step that ran out of waiting time as timed out', () => {
    const timedOut = (status: string) => workflowToQuant(workflow({ status }))?.timedOut;
    expect(timedOut('expired')).toBe(true);
    expect(timedOut('failed')).toBe(false);
    expect(timedOut('canceled')).toBe(false);
  });

  it('reads the refund per Buzz account, never more than that account was charged', () => {
    const failed = (list: Array<{ type: string; amount: number; accountType: string }>) =>
      workflowToQuant({ ...workflow({ status: 'failed' }), transactions: { list } });
    const debit = { type: 'debit', amount: 7, accountType: 'yellow' };
    expect(failed([debit])).toMatchObject({ charged: 7, refunded: null });
    expect(failed([debit, { type: 'credit', amount: 9, accountType: 'yellow' }])).toMatchObject({
      charged: 7,
      refunded: 7,
    });
    expect(failed([debit, { type: 'credit', amount: 7, accountType: 'blue' }])).toMatchObject({
      refunded: null,
    });
  });

  it('skips a workflow with no quant step', () => {
    expect(workflowToQuant({ id: 'wf2', steps: [{ $type: 'imageGen' }] })).toBeNull();
  });
});

describe('signalCallbacks', () => {
  it("sends step events to the user's workflow-update signal, and nothing without an endpoint", () => {
    expect(signalCallbacks('https://signals.example/', 42)).toEqual([
      {
        url: 'https://signals.example/users/42/signals/orchestrator:workflow-update',
        type: ['step:*'],
      },
    ]);
    expect(signalCallbacks(undefined, 42)).toBeUndefined();
  });
});

describe('parseVersionInput', () => {
  it.each([
    ['123', 123],
    ['https://civitai.com/models/10/x?modelVersionId=456', 456],
    ['https://civitai.com/api/v1/model-versions/789', 789],
    ['https://civitai.com/models/10', null],
    ['nonsense', null],
  ])('%s → %s', (input, expected) => {
    expect(parseVersionInput(input)).toBe(expected);
  });
});
