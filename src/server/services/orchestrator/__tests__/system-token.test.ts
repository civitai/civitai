import * as OrchestrationClient from '@civitai/orchestration-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';

vi.hoisted(() => {
  process.env.AUTH_JWT_ISSUER ??= 'https://auth.test';
});

// setup.ts stubs the package; the request interceptor under test lives in the real client.
const realClient = await vi.importActual<typeof OrchestrationClient>(
  '@civitai/orchestration-client'
);
vi.mocked(OrchestrationClient.createCivitaiClient).mockImplementation(
  realClient.createCivitaiClient
);

const { getSystemOrchestratorToken, systemOrchestratorFetch } = await import(
  '~/server/services/orchestrator/system-token'
);
const { internalOrchestratorClient } = await import('~/server/services/orchestrator/client');
const { default: orchestratorCaller } = await import(
  '~/server/http/orchestrator/orchestrator.caller'
);

/** The hub mints hub-token-1, -2, …; the orchestrator refuses hub-token-1. Returns what was sent. */
function stubNetwork() {
  let minted = 0;
  const sent: (string | null)[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/api/auth/oauth/token'))
      return Response.json({ access_token: `hub-token-${++minted}`, expires_in: 900 });
    const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
    sent.push(headers.get('authorization'));
    return new Response('{}', { status: sent.at(-1) === 'Bearer hub-token-1' ? 401 : 200 });
  });
  return sent;
}

// Each test starts past the previous one's per-process token-replacement floor (hub-service-token.ts).
let clock = Date.now();
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime((clock += 60_000));
  installFakeCacheRedis();
  setEnv({
    SERVICE_CLIENT_ID: 'site',
    SERVICE_CLIENT_SECRET: 's3cret',
    ORCHESTRATOR_RESOURCE: 'https://orchestration.civitai.com',
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the system orchestrator credential', () => {
  it('is the classical key while the orchestrator resource is not set', async () => {
    setEnv({ ORCHESTRATOR_RESOURCE: undefined, ORCHESTRATOR_ACCESS_TOKEN: 'classic' });
    expect(await getSystemOrchestratorToken()).toBe('classic');
  });

  it('goes out on the client, and a 401 gets the next request a fresh token', async () => {
    const sent = stubNetwork();

    await internalOrchestratorClient.get({ url: '/v2/consumer/workflows' });
    await orchestratorCaller.get('/v1/x');

    expect(sent).toEqual(['Bearer hub-token-1', 'Bearer hub-token-2']);
  });

  it('goes out on systemOrchestratorFetch, and a 401 gets the next call a fresh token', async () => {
    const sent = stubNetwork();

    expect((await systemOrchestratorFetch('/v1/x')).status).toBe(401);
    expect((await systemOrchestratorFetch('/v1/x')).status).toBe(200);
    expect(sent).toEqual(['Bearer hub-token-1', 'Bearer hub-token-2']);
  });
});
