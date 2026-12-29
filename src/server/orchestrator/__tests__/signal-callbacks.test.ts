import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { SignalMessages } from '~/server/common/enums';
import type * as OrchestratorUtils from '~/server/orchestrator/orchestrator.utils';

const HUB = 'https://hub.test';
const SIGNALS = 'http://signals.test';
const PLAIN = `${SIGNALS}/users/7/signals/${SignalMessages.WorkflowUpdate}`;
const SIGNED = `${PLAIN}?signature=abc`;

let network: ReturnType<typeof vi.fn>;
let signals: (request: { url: string; authorization: string | null }) => Response;
let getWorkflowCallbacks: typeof OrchestratorUtils.getWorkflowCallbacks;

const signalsRequests = () =>
  network.mock.calls.filter(([url]) => String(url).startsWith(SIGNALS)).map(([url]) => String(url));

beforeEach(async () => {
  vi.stubEnv('AUTH_JWT_ISSUER', HUB);
  installFakeCacheRedis();
  signals = () => Response.json({ url: SIGNED, expiresAt: '2030-01-01T00:00:00Z' });
  network = vi.fn(async (url: string, init?: RequestInit) =>
    String(url).startsWith(HUB)
      ? Response.json({ access_token: 'site-token', token_type: 'Bearer', expires_in: 900 })
      : signals({ url, authorization: new Headers(init?.headers).get('authorization') })
  );
  vi.stubGlobal('fetch', network);
  setEnv({
    SIGNALS_ENDPOINT: SIGNALS,
    ORCHESTRATOR_CLIENT_ID: 'site',
    ORCHESTRATOR_CLIENT_SECRET: 'secret',
    SIGNALS_RESOURCE: 'https://signals.resource.test',
  });
  vi.resetModules();
  ({ getWorkflowCallbacks } = await import('~/server/orchestrator/orchestrator.utils'));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('workflow callbacks to signals', () => {
  it('hands the orchestrator a url signals signed for that user and signal, asked for once', async () => {
    let authorization: string | null = null;
    signals = (request) => {
      authorization = request.authorization;
      return Response.json({ url: SIGNED, expiresAt: '2030-01-01T00:00:00Z' });
    };

    expect(await getWorkflowCallbacks(7)).toEqual([{ url: SIGNED, type: ['step:*'] }]);
    expect(await getWorkflowCallbacks(7)).toEqual([{ url: SIGNED, type: ['step:*'] }]);

    expect(signalsRequests()).toEqual([`${PLAIN}/signedUrl`]);
    expect(authorization).toBe('Bearer site-token');
  });

  it('submits with the plain url when signals will not sign one', async () => {
    signals = () => new Response(null, { status: 503 });

    expect(await getWorkflowCallbacks(7)).toEqual([{ url: PLAIN, type: ['step:*'] }]);
  });

  it('uses the plain url and asks nobody when no signals resource is set', async () => {
    setEnv({ SIGNALS_RESOURCE: undefined });

    expect(await getWorkflowCallbacks(7)).toEqual([{ url: PLAIN, type: ['step:*'] }]);
    expect(network).not.toHaveBeenCalled();
  });
});
