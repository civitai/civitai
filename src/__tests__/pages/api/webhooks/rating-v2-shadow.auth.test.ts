import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import '~/__tests__/mocks/logging.mock';

// The route through its REAL webhook wrapper: a caller without the webhook credential reaches neither
// the workflow read-back nor the database.

const { mockGetWorkflow } = vi.hoisted(() => ({ mockGetWorkflow: vi.fn() }));
// The suite-wide env default (src/__tests__/mocks/env.mock.ts).
const TOKEN = 'test-webhook-token';

vi.mock('@civitai/orchestration-client', async (importOriginal) => ({
  ...(await importOriginal<typeof OrchestrationClient>()),
  getWorkflow: mockGetWorkflow,
}));

import type * as OrchestrationClient from '@civitai/orchestration-client';

const handler = (await import('~/pages/api/webhooks/rating-v2-shadow')).default;

async function call({ query = {}, headers = {} }: { query?: object; headers?: object }) {
  const req = { method: 'POST', query, headers, body: { workflowId: 'wf-shadow' } } as never;
  let statusCode = 0;
  const res = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    json: () => res,
    send: () => res,
    setHeader: () => res,
    end: () => res,
  };
  await handler(req, res as never);
  return statusCode;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetWorkflow.mockResolvedValue({
    data: {
      tags: ['rating-v2-shadow'],
      metadata: { imageId: 7 },
      steps: [
        {
          $type: 'imageScanning',
          status: 'succeeded',
          metadata: { imageId: 7 },
          output: {
            ratingV2: {
              status: 'ok',
              modelRef: 'radio-alpha',
              checkpointSha256: 'c0ffee',
              sexual: { label: 'S1' },
              violence: { label: 'V0' },
            },
          },
        },
      ],
    },
  });
  dbMock.dbWrite.$executeRaw.mockResolvedValue(1 as never);
});

describe('rating-v2-shadow webhook — auth', () => {
  it.each([
    ['no credential', {}],
    ['a wrong query token', { query: { token: 'wrong' } }],
    ['a wrong header token', { headers: { 'x-webhook-token': 'wrong' } }],
    [
      'a right query token under a wrong header token',
      { query: { token: TOKEN }, headers: { 'x-webhook-token': 'wrong' } },
    ],
  ])('refuses %s and writes nothing', async (_, request) => {
    expect(await call(request)).toBe(401);
    expect(mockGetWorkflow).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
  });

  it('accepts the webhook token and stores the axes', async () => {
    expect(await call({ query: { token: TOKEN } })).toBe(200);
    expect(mockGetWorkflow).toHaveBeenCalledOnce();
    expect(dbMock.dbWrite.$executeRaw).toHaveBeenCalledOnce();
  });
});

describe('rating-v2-shadow webhook — retry', () => {
  it('answers a failed workflow read-back with 400, the orchestrator retry signal, and writes nothing', async () => {
    mockGetWorkflow.mockResolvedValue({ data: undefined });

    expect(await call({ query: { token: TOKEN } })).toBe(400);
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
  });
});
