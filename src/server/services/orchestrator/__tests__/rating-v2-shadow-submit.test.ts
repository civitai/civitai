import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Flipt from '~/server/flipt/client';

// The REAL ingest submit, retry wrapper and shadow submit; only the orchestrator client's
// `submitWorkflow` (the network) and the Flipt evaluation are replaced.

const { mockClientSubmit, mockIsFlipt } = vi.hoisted(() => ({
  mockClientSubmit: vi.fn(),
  mockIsFlipt: vi.fn(),
}));

vi.mock('@civitai/orchestration-client', async (importOriginal) => ({
  ...(await importOriginal<typeof OrchestrationClient>()),
  submitWorkflow: mockClientSubmit,
}));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof Flipt>()),
  isFlipt: mockIsFlipt,
}));
vi.mock('~/env/client', () => ({ env: { NEXT_PUBLIC_IMAGE_LOCATION: 'https://image.test' } }));

import type * as OrchestrationClient from '@civitai/orchestration-client';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { FLIPT_FEATURE_FLAGS } from '~/server/flipt/client';
import {
  createImageIngestionRequest,
  imageIngestionLogName,
} from '~/server/services/orchestrator/orchestrator.service';

type Submitted = { body: { tags?: string[]; steps: { input: Record<string, unknown> }[] } };
const isShadow = (call: unknown[]) =>
  !!(call[0] as Submitted).body.tags?.includes('rating-v2-shadow');
const shadowCalls = () => mockClientSubmit.mock.calls.filter(isShadow);

const ingest = () =>
  createImageIngestionRequest({
    imageId: 42,
    url: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/name.png',
    callbackUrl: 'https://civitai.test/api/webhooks/image-scan-result',
  });

const accepted = (id: string) => ({
  data: { id },
  response: new Response(null, { status: 200 }),
});

beforeEach(() => {
  mockClientSubmit.mockReset().mockResolvedValue(accepted('wf-main'));
  mockIsFlipt.mockReset().mockResolvedValue(true);
  loggingMock.logToAxiom.mockReset();
});

describe('createImageIngestionRequest — rating-v2 shadow scan', () => {
  it('submits no second workflow while the flag is off for the image', async () => {
    mockIsFlipt.mockImplementation(
      async (flag: string) => flag !== FLIPT_FEATURE_FLAGS.IMAGE_AXIS_SHADOW_SCAN
    );

    const result = await ingest();
    await vi.waitFor(() =>
      expect(mockIsFlipt).toHaveBeenCalledWith('image-axis-shadow-scan', '42')
    );
    // Let the code after the flag read run: a submit that ignored the flag would land here.
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(result.data?.id).toBe('wf-main');
    expect(mockClientSubmit).toHaveBeenCalledTimes(1);
    expect(shadowCalls()).toEqual([]);
  });

  it('submits one radio-alpha workflow, tagged, on the system client, while the flag is on', async () => {
    await ingest();
    await vi.waitFor(() => expect(shadowCalls()).toHaveLength(1));

    const { body } = shadowCalls()[0][0] as Submitted & {
      body: { currencies: unknown[]; metadata: unknown; callbacks: { url: string }[] };
    };
    expect(body.steps).toHaveLength(1);
    expect(body.steps[0].input['rater-model']).toBe('radio-alpha');
    expect(body.currencies).toEqual([]);
    expect(body.metadata).toEqual({ imageId: 42 });
    expect(body.callbacks[0].url).toContain('/api/webhooks/rating-v2-shadow');
  });

  it('returns the ingest submit while the shadow submit is still hanging', async () => {
    mockClientSubmit.mockImplementation(async (opts: Submitted) =>
      isShadow([opts]) ? new Promise(() => undefined) : accepted('wf-main')
    );

    const outcome = await Promise.race([
      ingest().then((r) => r.data?.id),
      new Promise((resolve) => setTimeout(() => resolve('blocked on shadow submit'), 2_000)),
    ]);

    expect(outcome).toBe('wf-main');
  });

  it('logs a failed shadow submit under the ingest log name and still returns the ingest submit', async () => {
    mockClientSubmit.mockImplementation(async (opts: Submitted) =>
      isShadow([opts])
        ? { data: undefined, response: new Response(null, { status: 400 }) }
        : accepted('wf-main')
    );

    const result = await ingest();

    expect(result.data?.id).toBe('wf-main');
    await vi.waitFor(() =>
      expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          name: imageIngestionLogName(true),
          imageId: 42,
          error: expect.objectContaining({ message: 'rating-v2 shadow submit failed' }),
        })
      )
    );
  });
});
