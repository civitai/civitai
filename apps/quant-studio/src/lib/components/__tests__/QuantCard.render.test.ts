import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import type { HostContext } from '$lib/host';
import type { QuantRow, QuantState } from '$lib/quant-core';
import QuantCardHost from './QuantCardHost.svelte';

const FAILED_LINE = 'The conversion failed. Retry it to try again.';

const host = {
  backend: {},
  civitaiUrl: 'https://civitai.test',
  shareEnabled: false,
  hrefFor: () => '/new?modelVersionId=100&format=fp8',
  navigate: () => undefined,
} as unknown as HostContext;

const card = (state: QuantState, running: Partial<Pick<QuantRow, 'queued' | 'progress'>> = {}) => {
  const row: QuantRow = {
    workflowId: 'wf-1',
    createdAt: '2026-12-15T00:00:00Z',
    state,
    format: 'fp8',
    queued: false,
    progress: null,
    ...running,
    modelVersionId: 100,
    modelId: 10,
    modelName: 'Model',
    versionName: 'v1',
    estimatedSizeKB: null,
    sourcePrecision: null,
    blobId: null,
    charged: null,
    refunded: null,
  };
  return render(QuantCardHost, { props: { row, host } }).body;
};

describe('QuantCard', () => {
  it('tells the user a failed conversion failed, and offers Retry', () => {
    const body = card('failed');
    expect(body).toContain(FAILED_LINE);
    expect(body).toMatch(/>\s*Retry\s*</);
  });

  it('says it on no other state', () => {
    for (const state of ['running', 'ready', 'expired', 'blocked'] as const) {
      expect(card(state)).not.toContain(FAILED_LINE);
    }
  });

  it('shows a step waiting for a worker as Queued, with no progress bar', () => {
    const body = card('running', { queued: true });
    expect(body).toContain('Queued');
    expect(body).not.toContain('Conversion progress');
  });

  it('shows Finishing once the estimate runs out, not a stuck 100%', () => {
    const body = card('running', { progress: 1 });
    expect(body).toContain('Finishing…');
    expect(body).not.toContain('100%');
  });

  it('shows the percentage while the estimate is still running', () => {
    expect(card('running', { progress: 0.4 })).toContain('40% ·');
  });

  it('offers the workflow id on every state', () => {
    for (const state of ['running', 'ready', 'expired', 'blocked', 'failed'] as const)
      expect(card(state)).toContain('Copy workflow id');
  });
});
