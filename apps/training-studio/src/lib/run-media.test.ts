import { afterEach, describe, expect, it, vi } from 'vitest';
import { setHostContext, type HostContext } from './host';
import { samplesZip } from './run-media.svelte';
import type { TrainingDetail } from './data/trainingRows';

// trainingRows loads the SDK, whose dist Node's ESM loader refuses.
vi.mock('@civitai/orchestration-client', () => ({}));

const SAMPLE = 'https://orch.example/v2/consumer/blobs/S1.jpeg?sig=x';

describe('samplesZip', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reads every sample through the run, never through the dataset path', async () => {
    const sampleBlob = vi.fn(async () => new Blob(['sample']));
    const datasetBlob = vi.fn(async () => ({ blob: new Blob(['dataset']) }));
    setHostContext({
      backend: { sampleBlob, datasetBlob } as unknown as HostContext['backend'],
      config: { imageLocation: null, signalsEndpoint: null },
      hrefFor: () => '/',
      navigate: async () => {},
      refresh: async () => {},
    });
    const click = vi.fn();
    vi.stubGlobal('document', { createElement: () => ({ click }) });

    const detail = {
      workflowId: 'wf-1',
      name: 'My Char',
      base: 'SDXL',
      prompts: ['a cat'],
      epochs: [{ number: 1, samples: [SAMPLE], modelUrl: null }],
    } as unknown as TrainingDetail;
    const zip = samplesZip(() => detail);
    await zip.run();

    expect(sampleBlob).toHaveBeenCalledWith(SAMPLE, 'wf-1');
    expect(datasetBlob).not.toHaveBeenCalled();
    expect(zip.error).toBe('');
    expect(click).toHaveBeenCalledOnce();
  });
});
