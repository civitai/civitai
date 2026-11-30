import { afterEach, describe, expect, it, vi } from 'vitest';
import { setEnv } from '~/__tests__/mocks/env.mock';

vi.hoisted(() => {
  process.env.AUTH_JWT_ISSUER ??= 'https://auth.test';
});

const { getSystemOrchestratorToken } = await import('~/server/services/orchestrator/system-token');

const hub = vi.fn(async () =>
  Response.json({ access_token: 'hub-token', token_type: 'Bearer', expires_in: 900 })
);

afterEach(() => vi.unstubAllGlobals());

describe('getSystemOrchestratorToken', () => {
  it('mints one hub token for the orchestration resource and reuses it', async () => {
    setEnv({ ORCHESTRATOR_CLIENT_ID: 'site', ORCHESTRATOR_CLIENT_SECRET: 's3cret' });
    vi.stubGlobal('fetch', hub);

    expect(await getSystemOrchestratorToken()).toBe('hub-token');
    expect(await getSystemOrchestratorToken()).toBe('hub-token');

    expect(hub).toHaveBeenCalledTimes(1);
    const [url, init] = hub.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/\/api\/auth\/oauth\/token$/);
    const body = new URLSearchParams(String(init.body));
    expect(body.get('grant_type')).toBe('client_credentials');
    expect(body.get('resource')).toBe('https://orchestration.civitai.com');
  });

  it('uses the classical key when no service client is configured', async () => {
    setEnv({
      ORCHESTRATOR_CLIENT_ID: undefined,
      ORCHESTRATOR_CLIENT_SECRET: undefined,
      ORCHESTRATOR_ACCESS_TOKEN: 'classic',
    });
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);

    expect(await getSystemOrchestratorToken()).toBe('classic');
    expect(fetch).not.toHaveBeenCalled();
  });
});
