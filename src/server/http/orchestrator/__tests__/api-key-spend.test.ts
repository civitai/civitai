import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { envMock } from '~/__tests__/mocks/env.mock';
import { deleteAuthSubject } from '~/server/http/orchestrator/api-key-spend';

describe('deleteAuthSubject', () => {
  const mockFetch = vi.fn();

  beforeEach(() => {
    envMock.set({
      ORCHESTRATOR_ENDPOINT: 'https://orchestrator.test',
      ORCHESTRATOR_ACCESS_TOKEN: 'test-token',
    });
    mockFetch.mockReset();
    vi.stubGlobal('fetch', mockFetch);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("deletes the subject's limits record", async () => {
    mockFetch.mockResolvedValue(new Response(null, { status: 204 }));
    await deleteAuthSubject({ userId: 7, subject: { type: 'oauth', id: 'client/1' } });
    expect(mockFetch).toHaveBeenCalledWith(
      'https://orchestrator.test/v1/manager/users/7/auth/oauth/client%2F1/limits',
      expect.objectContaining({ method: 'DELETE' })
    );
  });

  it('rejects when the orchestrator answers 404', async () => {
    mockFetch.mockResolvedValue(new Response(null, { status: 404 }));
    await expect(
      deleteAuthSubject({ userId: 7, subject: { type: 'apiKey', id: 1 } })
    ).rejects.toThrow('404');
  });
});
