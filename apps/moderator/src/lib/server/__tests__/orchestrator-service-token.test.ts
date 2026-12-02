import { beforeEach, describe, expect, it, vi } from 'vitest';

// Each orchestrator call the app makes as itself: a hub service token when ORCHESTRATOR_CLIENT_ID and
// ORCHESTRATOR_CLIENT_SECRET are set, the classical key when they are not, and a refused mint lands in
// the failure each call already returns.

const h = vi.hoisted(() => ({
  env: {} as Record<string, string | undefined>,
  logs: [] as Record<string, unknown>[],
}));

vi.mock('$env/dynamic/private', () => ({ env: h.env }));
vi.mock('../axiom', () => ({
  logAxiomError: vi.fn(async () => undefined),
  logToAxiom: vi.fn(async (entry: Record<string, unknown>) => {
    h.logs.push(entry);
  }),
}));
vi.mock('../db', () => ({ dbRead: {} }));

const orchestrator = await import('../orchestrator');
const { getUserGeneratedWorkflows } = await import('../user-workflows.service');
const { orchestratorEnv } = await import('../xguard-api');
const { scan } = await import('../../../../xguard-lab/xguard-client');
const { readMergeAnalysis } = await import('../model-merge-analysis.service');

const HUB_TOKEN_URL = 'https://auth.test/api/auth/oauth/token';
let mintStatus: number;
let mints: number;
let orchestratorStatus: number;
let orchestratorCalls: {
  url: string;
  method: string;
  body: string;
  authorization: string | null;
}[];
let clientSeq = 0;

function useClient() {
  // A distinct client per test, so a token cached by an earlier test is never reused.
  h.env.ORCHESTRATOR_CLIENT_ID = `moderator-test-${++clientSeq}`;
  h.env.ORCHESTRATOR_CLIENT_SECRET = 'secret';
}

beforeEach(() => {
  vi.unstubAllGlobals();
  for (const key of Object.keys(h.env)) delete h.env[key];
  Object.assign(h.env, {
    ORCHESTRATOR_ENDPOINT: 'https://orchestration.civitai.com',
    ORCHESTRATOR_ACCESS_TOKEN: 'classic-key',
  });
  process.env.AUTH_JWT_ISSUER = 'https://auth.test';
  mintStatus = 200;
  mints = 0;
  orchestratorStatus = 200;
  orchestratorCalls = [];
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url === HUB_TOKEN_URL) {
      mints++;
      return mintStatus === 200
        ? Response.json({ access_token: `hub-token-${mints}`, expires_in: 900 })
        : new Response('', { status: mintStatus });
    }
    orchestratorCalls.push({
      url: request.url,
      method: request.method,
      body: await request.text(),
      authorization: request.headers.get('authorization'),
    });
    return orchestratorStatus === 200
      ? Response.json({ items: [] })
      : new Response('', { status: orchestratorStatus });
  });
});

const sentWith = () => orchestratorCalls.map((c) => c.authorization);

describe('manager calls (orchestrator.ts)', () => {
  it('send the hub token when the client env is set', async () => {
    useClient();
    expect(await orchestrator.releaseModerationGate('wf-1', true)).toEqual({ ok: true });
    expect(await orchestrator.revokeOrchestratorUserTokens(42)).toBe(true);
    expect(sentWith()).toEqual(['Bearer hub-token-1', 'Bearer hub-token-1']);
    expect(orchestratorCalls[0]).toMatchObject({
      url: 'https://orchestration.civitai.com/v1/manager/workflows/wf-1/moderation-gate',
      method: 'POST',
      body: JSON.stringify({ approved: true }),
    });
  });

  it('send the classical key when the client env is missing', async () => {
    expect(await orchestrator.releaseModerationGate('wf-1', true)).toEqual({ ok: true });
    expect(sentWith()).toEqual(['Bearer classic-key']);
  });

  it('are configured by the client env alone', async () => {
    delete h.env.ORCHESTRATOR_ACCESS_TOKEN;
    useClient();
    expect(orchestrator.isOrchestratorConfigured()).toBe(true);
    expect(await orchestrator.getManagerWorkflow('wf-1')).toMatchObject({ ok: true });
    expect(sentWith()).toEqual(['Bearer hub-token-1']);
  });

  it('report a refused mint as the failure each already returns', async () => {
    useClient();
    mintStatus = 401;
    expect(await orchestrator.releaseModerationGate('wf-1', true)).toEqual({
      ok: false,
      error: 'Could not reach the orchestrator.',
    });
    expect(await orchestrator.getManagerWorkflow('wf-1')).toEqual({
      ok: false,
      status: 0,
      gone: false,
      error: 'Could not reach the orchestrator.',
    });
    expect(await orchestrator.revokeOrchestratorUserTokens(42)).toBe(false);
    await expect(orchestrator.probeOrchestratorBlob('blob-key')).rejects.toThrow(
      'hub service token refused: 401'
    );
    expect(orchestratorCalls).toEqual([]);
  });
});

describe('the SDK client', () => {
  it('authorizes each request with the hub token when the client env is set', async () => {
    useClient();
    await readMergeAnalysis('wf-1');
    expect(sentWith()).toEqual(['Bearer hub-token-1']);
  });

  it('authorizes with the classical key when the client env is missing', async () => {
    await readMergeAnalysis('wf-1');
    expect(sentWith()).toEqual(['Bearer classic-key']);
  });

  it('reports a refused mint as "could not be asked", not a throw', async () => {
    useClient();
    mintStatus = 401;
    expect(await readMergeAnalysis('wf-1')).toBeUndefined();
    expect(orchestratorCalls).toEqual([]);
  });
});

describe('a 401 from the orchestrator', () => {
  it('drops the hub token, so the next call mints a fresh one', async () => {
    useClient();
    orchestratorStatus = 401;
    await orchestrator.releaseModerationGate('wf-1', true);
    orchestratorStatus = 200;
    await readMergeAnalysis('wf-1');
    expect(sentWith()).toEqual(['Bearer hub-token-1', 'Bearer hub-token-2']);
  });

  it('drops it on the SDK path too', async () => {
    useClient();
    orchestratorStatus = 401;
    await readMergeAnalysis('wf-1');
    orchestratorStatus = 200;
    await orchestrator.getManagerWorkflow('wf-1');
    expect(sentWith()).toEqual(['Bearer hub-token-1', 'Bearer hub-token-2']);
  });
});

describe('the credential log', () => {
  it('says once per process which credential the app uses', async () => {
    useClient();
    h.logs.length = 0;
    vi.resetModules();
    const fresh = await import('../orchestrator');
    await fresh.releaseModerationGate('wf-1', true);
    await fresh.getManagerWorkflow('wf-1');
    expect(h.logs).toEqual([
      { type: 'info', name: 'orchestrator-credential', payload: { kind: 'service' } },
    ]);
  });
});

describe('an endpoint that is not the orchestration resource', () => {
  it('leaves the app unconfigured, logs it, and sends nothing, not even the classical key', async () => {
    useClient();
    h.env.ORCHESTRATOR_ENDPOINT = 'https://orchestration-dev.civitai.com';
    h.logs.length = 0;
    expect(orchestrator.isOrchestratorConfigured()).toBe(false);
    expect(await orchestrator.releaseModerationGate('wf-1', true)).toEqual({
      ok: false,
      error: 'Orchestrator is not configured.',
    });
    expect(h.logs).toEqual([
      {
        type: 'error',
        name: 'orchestrator-credential-misconfigured',
        payload: {
          endpointOrigin: 'https://orchestration-dev.civitai.com',
          resourceOrigin: 'https://orchestration.civitai.com',
        },
      },
    ]);
    expect(orchestratorCalls).toEqual([]);
    expect(mints).toBe(0);
  });
});

describe('ORCHESTRATOR_MODE=dev', () => {
  it('stays on the classical key even with the client env set', async () => {
    useClient();
    h.env.ORCHESTRATOR_MODE = 'dev';
    await orchestrator.releaseModerationGate('wf-1', true);
    await readMergeAnalysis('wf-1');
    expect(sentWith()).toEqual(['Bearer classic-key', 'Bearer classic-key']);
    expect(mints).toBe(0);
  });
});

describe('user workflow queries (user-workflows.service.ts)', () => {
  it('send the hub token when the client env is set', async () => {
    useClient();
    await getUserGeneratedWorkflows(7);
    expect(sentWith()).toEqual(['Bearer hub-token-1']);
  });

  it('send the classical key when the client env is missing', async () => {
    await getUserGeneratedWorkflows(7);
    expect(sentWith()).toEqual(['Bearer classic-key']);
  });

  it('throw on a refused mint, as on a refused query', async () => {
    useClient();
    mintStatus = 503;
    await expect(getUserGeneratedWorkflows(7)).rejects.toThrow('hub service token refused: 503');
  });
});

describe('xguard lab config (xguard-api.ts)', () => {
  const tokenOf = async () => {
    const { token } = orchestratorEnv();
    return typeof token === 'string' || !token ? token : token.token();
  };

  it('hands the lab the hub token when the client env is set', async () => {
    useClient();
    expect(await tokenOf()).toBe('hub-token-1');
  });

  it('hands the lab the classical key when the client env is missing, and nothing for ORCHESTRATOR_TOKEN', async () => {
    expect(await tokenOf()).toBe('classic-key');
    delete h.env.ORCHESTRATOR_ACCESS_TOKEN;
    h.env.ORCHESTRATOR_TOKEN = 'older-key';
    expect(await tokenOf()).toBeUndefined();
  });

  it('refuses a scan, sending no key, when the app has no credential for an off-origin endpoint', async () => {
    useClient();
    h.env.ORCHESTRATOR_ENDPOINT = 'https://orchestration-dev.civitai.com';
    const prior = process.env.ORCHESTRATOR_ACCESS_TOKEN;
    process.env.ORCHESTRATOR_ACCESS_TOKEN = 'classic-key';
    try {
      await expect(
        scan({ input: { positivePrompt: 'p' }, policies: [], orchestrator: orchestratorEnv() })
      ).rejects.toThrow('Orchestrator is not configured.');
    } finally {
      if (prior === undefined) delete process.env.ORCHESTRATOR_ACCESS_TOKEN;
      else process.env.ORCHESTRATOR_ACCESS_TOKEN = prior;
    }
    expect(orchestratorCalls).toEqual([]);
    expect(mints).toBe(0);
  });

  it('drops a hub token the orchestrator refuses a scan with', async () => {
    useClient();
    orchestratorStatus = 401;
    const orchestrator = orchestratorEnv();
    const scanOnce = () => scan({ input: { positivePrompt: 'p' }, policies: [], orchestrator });
    await expect(scanOnce()).rejects.toThrow('orchestrator HTTP 401');
    await expect(scanOnce()).rejects.toThrow('orchestrator HTTP 401');
    expect(sentWith()).toEqual(['Bearer hub-token-1', 'Bearer hub-token-2']);
  });
});
