import { afterEach, describe, expect, it, vi } from 'vitest';
import { setHostContext, type HostContext } from './host';
import { samplesZip } from './run-media.svelte';
import type { TrainingDetail } from './data/trainingRows';

// trainingRows loads the SDK, whose dist Node's ESM loader refuses.
vi.mock('@civitai/orchestration-client', () => ({}));

const SAMPLE = 'https://orch.example/v2/consumer/blobs/S1.jpeg?sig=x';
// A legacy run's sample: a plain signed storage URL, readable neither as a consumer blob nor directly.
const LEGACY = 'https://storage.civitai.example/training/S0.jpeg?X-Amz-Signature=y';
// The same, on a host without "civitai" in it: only the dev preview may fetch it directly.
const OFFSITE = 'https://storage.example/legacy/a.png?X-Sig=1';

function setup({ devPreview }: { devPreview?: boolean } = {}) {
  const sampleBlob = vi.fn(async () => new Blob(['sample']));
  const datasetBlob = vi.fn(async () => ({ blob: new Blob(['dataset']) }));
  setHostContext({
    backend: { sampleBlob, datasetBlob } as unknown as HostContext['backend'],
    config: { imageLocation: null, signalsEndpoint: null, devPreview },
    hrefFor: () => '/',
    navigate: async () => {},
    refresh: async () => {},
  });
  const click = vi.fn();
  vi.stubGlobal('document', { createElement: () => ({ click }) });
  const fetch = vi.fn(async () => new Response('direct'));
  vi.stubGlobal('fetch', fetch);
  return { sampleBlob, datasetBlob, click, fetch };
}

const runWith = (samples: (string | null)[]) =>
  ({
    workflowId: 'wf-1',
    name: 'My Char',
    base: 'SDXL',
    prompts: samples.map((_, i) => `prompt ${i + 1}`),
    epochs: [{ number: 1, samples, modelUrl: null }],
  } as unknown as TrainingDetail);

describe('samplesZip', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('is unavailable on a legacy run and fetches nothing', async () => {
    const { sampleBlob, click, fetch } = setup();
    const zip = samplesZip(() => runWith([LEGACY, null]));
    expect(zip.available).toBe(false);
    await zip.run();
    expect(sampleBlob).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
  });

  it('never fetches an off-civitai sample directly outside the dev preview', async () => {
    const { sampleBlob, click, fetch } = setup();
    const zip = samplesZip(() => runWith([OFFSITE]));
    expect(zip.available).toBe(false);
    await zip.run();
    expect(fetch).not.toHaveBeenCalled();
    expect(sampleBlob).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
  });

  it('fetches a stand-in sample directly in the dev preview', async () => {
    const { sampleBlob, click, fetch } = setup({ devPreview: true });
    const zip = samplesZip(() => runWith([OFFSITE]));
    expect(zip.available).toBe(true);
    await zip.run();
    expect(fetch).toHaveBeenCalledWith(OFFSITE);
    expect(sampleBlob).not.toHaveBeenCalled();
    expect(click).toHaveBeenCalledOnce();
  });

  it('zips only the run-readable samples of a mixed run, without reporting the rest missing', async () => {
    const { sampleBlob, click, fetch } = setup();
    const zip = samplesZip(() => runWith([LEGACY, SAMPLE]));
    expect(zip.available).toBe(true);
    await zip.run();
    expect(sampleBlob).toHaveBeenCalledOnce();
    expect(sampleBlob).toHaveBeenCalledWith(SAMPLE, 'wf-1');
    expect(fetch).not.toHaveBeenCalled();
    expect(zip.error).toBe('');
    expect(click).toHaveBeenCalledOnce();
  });

  it('reads every sample through the run, never through the dataset path', async () => {
    const { sampleBlob, datasetBlob, click } = setup();
    const zip = samplesZip(() => runWith([SAMPLE]));
    await zip.run();

    expect(sampleBlob).toHaveBeenCalledWith(SAMPLE, 'wf-1');
    expect(datasetBlob).not.toHaveBeenCalled();
    expect(zip.error).toBe('');
    expect(click).toHaveBeenCalledOnce();
  });
});
