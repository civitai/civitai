import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ logs: [] as Record<string, unknown>[] }));
vi.mock('$lib/server/axiom', () => ({
  logToAxiom: (entry: Record<string, unknown>) => {
    h.logs.push(entry);
    return Promise.resolve();
  },
}));

import { expireOrchestratorUserTokens } from '../orchestrator-cache';

const HUB_TOKEN_URL = 'https://auth.test/api/auth/oauth/token';
let mintStatus = 200;
let mints = 0;
// Each orchestrator call takes the next status; 204 once they run out.
let orchestratorStatuses: number[] = [];
let calls: { url: string; authorization: string | null }[] = [];

beforeEach(() => {
  calls = [];
  h.logs.length = 0;
  mintStatus = 200;
  mints = 0;
  orchestratorStatuses = [];
  process.env.AUTH_JWT_ISSUER = 'https://auth.test';
  process.env.ORCHESTRATOR_ENDPOINT = 'https://orchestration.civitai.com';
  process.env.ORCHESTRATOR_ACCESS_TOKEN = 'classic-key';
  delete process.env.ORCHESTRATOR_CLIENT_ID;
  delete process.env.ORCHESTRATOR_CLIENT_SECRET;
  delete process.env.ORCHESTRATOR_MODE;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, authorization: new Headers(init?.headers).get('authorization') });
      if (url === HUB_TOKEN_URL) {
        mints++;
        return mintStatus === 200
          ? Response.json({
              access_token: mints === 1 ? 'hub-token' : `hub-token-${mints}`,
              expires_in: 900,
            })
          : new Response('', { status: mintStatus });
      }
      return new Response(null, { status: orchestratorStatuses.shift() ?? 204 });
    })
  );
});
afterEach(() => vi.unstubAllGlobals());

const orchestratorCall = () =>
  calls.find((c) => c.url.startsWith('https://orchestration.civitai.com'));

describe('orchestrator cache calls from the hub', () => {
  it('send a hub service token when the orchestrator client env is set', async () => {
    process.env.ORCHESTRATOR_CLIENT_ID = 'hub-cache-client';
    process.env.ORCHESTRATOR_CLIENT_SECRET = 'secret';

    expect(await expireOrchestratorUserTokens(7)).toBe(true);
    expect(orchestratorCall()?.authorization).toBe('Bearer hub-token');
  });

  it('log which credential they use, once, and its kind on each invalidation', async () => {
    process.env.ORCHESTRATOR_CLIENT_ID = 'hub-cache-client-logs';
    process.env.ORCHESTRATOR_CLIENT_SECRET = 'secret';

    // A fresh module: whether the credential was already logged is per process.
    vi.resetModules();
    const fresh = await import('../orchestrator-cache');
    await fresh.expireOrchestratorUserTokens(7);
    await fresh.expireOrchestratorUserTokens(8);
    expect(h.logs).toEqual([
      { type: 'info', name: 'orchestrator-credential', payload: { kind: 'service' } },
      {
        type: 'info',
        name: 'orchestrator-cache-invalidated',
        message: 'user-tokens',
        payload: { credentialKind: 'service' },
      },
      {
        type: 'info',
        name: 'orchestrator-cache-invalidated',
        message: 'user-tokens',
        payload: { credentialKind: 'service' },
      },
    ]);
  });

  it('stay on the classical key in ORCHESTRATOR_MODE=dev', async () => {
    process.env.ORCHESTRATOR_CLIENT_ID = 'hub-cache-client-dev';
    process.env.ORCHESTRATOR_CLIENT_SECRET = 'secret';
    process.env.ORCHESTRATOR_MODE = 'dev';

    expect(await expireOrchestratorUserTokens(7)).toBe(true);
    expect(orchestratorCall()?.authorization).toBe('Bearer classic-key');
    expect(mints).toBe(0);
  });

  it('send the classical key when the client env is missing', async () => {
    expect(await expireOrchestratorUserTokens(7)).toBe(true);
    expect(orchestratorCall()?.authorization).toBe('Bearer classic-key');
    expect(calls.some((c) => c.url === HUB_TOKEN_URL)).toBe(false);
  });

  it('report a refused mint as the logged failure the call already returns', async () => {
    process.env.ORCHESTRATOR_CLIENT_ID = 'hub-cache-client-refused';
    process.env.ORCHESTRATOR_CLIENT_SECRET = 'secret';
    mintStatus = 401;

    expect(await expireOrchestratorUserTokens(7)).toBe(false);
    expect(orchestratorCall()).toBeUndefined();
    expect(h.logs.map((l) => l.name)).toContain('orchestrator-cache-invalidate-failed');
  });

  const orchestratorAuths = () =>
    calls
      .filter((c) => c.url.startsWith('https://orchestration.civitai.com'))
      .map((c) => c.authorization);

  it('resend once with a fresh hub token after a 401, since nothing else retries the bust', async () => {
    process.env.ORCHESTRATOR_CLIENT_ID = 'hub-cache-client-401';
    process.env.ORCHESTRATOR_CLIENT_SECRET = 'secret';
    orchestratorStatuses = [401, 204];

    expect(await expireOrchestratorUserTokens(7)).toBe(true);
    expect(orchestratorAuths()).toEqual(['Bearer hub-token', 'Bearer hub-token-2']);
  });

  it('fail after a second 401 without trying a third time', async () => {
    process.env.ORCHESTRATOR_CLIENT_ID = 'hub-cache-client-401-twice';
    process.env.ORCHESTRATOR_CLIENT_SECRET = 'secret';
    orchestratorStatuses = [401, 401];

    expect(await expireOrchestratorUserTokens(7)).toBe(false);
    expect(orchestratorAuths()).toEqual(['Bearer hub-token', 'Bearer hub-token-2']);
    expect(h.logs.map((l) => l.name)).toContain('orchestrator-cache-invalidate-failed');
  });
});
