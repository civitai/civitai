import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockFetch } = vi.hoisted(() => ({ mockFetch: vi.fn() }));
vi.mock('~/env/server', () => ({ env: { ORCHESTRATOR_ENDPOINT: 'https://orchestrator.test' } }));
vi.mock('~/server/services/orchestrator/system-token', () => ({
  isSystemOrchestratorConfigured: () => true,
  systemOrchestratorFetch: mockFetch,
}));

import { deleteAuthSubject } from '~/server/http/orchestrator/api-key-spend';

describe('deleteAuthSubject', () => {
  beforeEach(() => vi.clearAllMocks());

  it("deletes the subject's limits record", async () => {
    mockFetch.mockResolvedValue(new Response(null, { status: 204 }));
    await deleteAuthSubject({ userId: 7, subject: { type: 'oauth', id: 'client/1' } });
    expect(mockFetch).toHaveBeenCalledWith('/v1/manager/users/7/auth/oauth/client%2F1/limits', {
      method: 'DELETE',
    });
  });

  it('rejects when the orchestrator answers 404', async () => {
    mockFetch.mockResolvedValue(new Response(null, { status: 404 }));
    await expect(
      deleteAuthSubject({ userId: 7, subject: { type: 'apiKey', id: 1 } })
    ).rejects.toThrow('404');
  });
});
