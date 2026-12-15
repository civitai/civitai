import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The client resolves a non-2xx instead of throwing. A remix run binds its seal with a patch whose
 * `test` op the orchestrator refuses with a 400 when the seal moved, so the bind relies on
 * `throwOnError` turning that refusal into a throw.
 */

vi.mock('@civitai/orchestration-client', () => ({
  addWorkflowTag: vi.fn(),
  deleteWorkflow: vi.fn(),
  getWorkflow: vi.fn(),
  patchWorkflow: vi.fn(),
  queryWorkflows: vi.fn(),
  removeWorkflowTag: vi.fn(),
  submitWorkflow: vi.fn(),
  updateWorkflow: vi.fn(),
  handleError: vi.fn(() => 'orchestrator error'),
  createCivitaiClient: vi.fn().mockReturnValue({
    getConfig: () => ({ baseUrl: 'https://orchestration.civitai.com' }),
  }),
}));

import { patchWorkflow as clientPatchWorkflow } from '@civitai/orchestration-client';
import { patchWorkflows } from '../workflows';

const refused = {
  data: undefined,
  error: { errors: { messages: ['The current value is not equal to the test value.'] } },
  response: { ok: false, status: 400 },
};
const input = [
  {
    workflowId: 'wf-1',
    patches: [
      { op: 'test' as const, path: '/metadata/remixRun/seal', value: 'old' },
      { op: 'replace' as const, path: '/metadata/remixRun/seal', value: 'new' },
    ],
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(clientPatchWorkflow).mockResolvedValue(refused as never);
});

describe('patchWorkflows', () => {
  it('throws on a refused patch, with its status, when asked to', async () => {
    await expect(patchWorkflows({ input, token: 't', throwOnError: true })).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('wf-1'),
    });
  });

  it('resolves an applied patch when asked to throw on errors', async () => {
    vi.mocked(clientPatchWorkflow).mockResolvedValue({
      data: {},
      error: undefined,
      response: { ok: true, status: 200 },
    } as never);
    await expect(
      patchWorkflows({ input, token: 't', throwOnError: true })
    ).resolves.toBeUndefined();
  });

  it('resolves a refused patch unseen by default, as its other callers expect', async () => {
    await expect(patchWorkflows({ input, token: 't' })).resolves.toBeUndefined();
  });
});
