import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ loadAuthEnv: vi.fn() }));
vi.mock('../env', () => ({ loadAuthEnv: h.loadAuthEnv }));

import {
  createServiceTokenSource,
  mintServiceToken,
  ORCHESTRATION_RESOURCE,
  serviceTokenFetch,
  ServiceTokenError,
  systemOrchestratorCredential,
} from '../service-token';

const input = { clientId: 'svc', clientSecret: 's3:cr%t', resource: 'https://a.test' };

beforeEach(() => {
  h.loadAuthEnv.mockReturnValue({ AUTH_JWT_ISSUER: 'https://auth.test' });
});
afterEach(() => vi.unstubAllGlobals());

describe('mintServiceToken', () => {
  it('asks the hub for a client_credentials token for the resource, as the client', async () => {
    const fetch = vi.fn(async () =>
      Response.json({ access_token: 'tok', token_type: 'Bearer', expires_in: 900 })
    );
    vi.stubGlobal('fetch', fetch);

    expect(await mintServiceToken(input)).toEqual({ accessToken: 'tok', expiresIn: 900 });

    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://auth.test/api/auth/oauth/token');
    const body = new URLSearchParams(String(init.body));
    expect(body.get('grant_type')).toBe('client_credentials');
    expect(body.get('resource')).toBe('https://a.test');
    expect(new Headers(init.headers).get('authorization')).toBe(
      `Basic ${Buffer.from('svc:s3%3Acr%25t').toString('base64')}`
    );
  });

  it('throws the status when the hub refuses', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 401 }))
    );

    const error = await mintServiceToken(input).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ServiceTokenError);
    expect((error as ServiceTokenError).status).toBe(401);
  });
});

describe('createServiceTokenSource', () => {
  const setup = (expiresIn = 90) => {
    let clock = 0;
    let minted = 0;
    const pending: Array<() => void> = [];
    let hold = false;
    const mint = vi.fn(async () => {
      minted++;
      const token = `tok-${minted}`;
      if (hold) await new Promise<void>((resolve) => pending.push(resolve));
      return { accessToken: token, expiresIn };
    });
    const source = createServiceTokenSource(input, { mint, now: () => clock });
    return {
      source,
      mint,
      at: (ms: number) => (clock = ms),
      holdMints: (on: boolean) => (hold = on),
      release: () => pending.splice(0).forEach((resolve) => resolve()),
    };
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it('serves a token for a third of its lifetime, refreshes in the background, never serves past two thirds', async () => {
    const t = setup(90);
    expect(await t.source.token()).toBe('tok-1');
    t.at(29_000);
    expect(await t.source.token()).toBe('tok-1');
    expect(t.mint).toHaveBeenCalledTimes(1);

    t.at(31_000);
    expect(await t.source.token()).toBe('tok-1');
    await settle();
    expect(t.mint).toHaveBeenCalledTimes(2);
    expect(await t.source.token()).toBe('tok-2');

    // tok-2 was minted at 31 s; past 31 + 60 s it is not served even once.
    t.at(92_000);
    expect(await t.source.token()).toBe('tok-3');
  });

  it('shares one mint between concurrent callers', async () => {
    const t = setup();
    t.holdMints(true);
    const calls = Array.from({ length: 10 }, () => t.source.token());
    t.release();
    expect(new Set(await Promise.all(calls))).toEqual(new Set(['tok-1']));
    expect(t.mint).toHaveBeenCalledTimes(1);
  });

  it('mints one replacement for a burst of rejections', async () => {
    const t = setup();
    await t.source.token();
    t.holdMints(true);
    const calls = Array.from({ length: 10 }, () => {
      t.source.invalidate();
      return t.source.token();
    });
    await settle();
    t.release();
    expect(new Set(await Promise.all(calls))).toEqual(new Set(['tok-2']));
    expect(t.mint).toHaveBeenCalledTimes(2);
  });

  it('mints at most one replacement per 30 s however often the token is rejected', async () => {
    const t = setup(900);
    await t.source.token();
    t.source.invalidate();
    expect(await t.source.token()).toBe('tok-2');

    t.at(10_000);
    t.source.invalidate();
    expect(await t.source.token()).toBe('tok-2');
    expect(t.mint).toHaveBeenCalledTimes(2);

    t.at(31_000);
    expect(await t.source.token()).toBe('tok-3');
  });

  it('does not keep a failed mint: the next call tries again', async () => {
    const mint = vi
      .fn()
      .mockRejectedValueOnce(new ServiceTokenError(503))
      .mockResolvedValueOnce({ accessToken: 'tok', expiresIn: 900 });
    const source = createServiceTokenSource(input, { mint, now: () => 0 });

    await expect(source.token()).rejects.toBeInstanceOf(ServiceTokenError);
    expect(await source.token()).toBe('tok');
  });

  it('bounds every mint with its own timeout', async () => {
    const signals: AbortSignal[] = [];
    const mint = vi.fn(async ({ signal }: { signal?: AbortSignal }) => {
      signals.push(signal!);
      return { accessToken: 'tok', expiresIn: 900 };
    });
    await createServiceTokenSource({ ...input, timeoutMs: 10 }, { mint }).token();

    expect(signals[0].aborted).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(signals[0].aborted).toBe(true);
  });
});

describe('systemOrchestratorCredential', () => {
  it('mints a hub token for the orchestration resource when the client env is set', async () => {
    const fetch = vi.fn(async () =>
      Response.json({ access_token: 'hub-tok', token_type: 'Bearer', expires_in: 900 })
    );
    vi.stubGlobal('fetch', fetch);
    const credential = systemOrchestratorCredential({
      ORCHESTRATOR_CLIENT_ID: 'orch-client',
      ORCHESTRATOR_CLIENT_SECRET: 'x',
      ORCHESTRATOR_ACCESS_TOKEN: 'classic',
      ORCHESTRATOR_ENDPOINT: `${ORCHESTRATION_RESOURCE}/`,
    });

    expect(credential?.kind).toBe('service');
    expect(await credential?.token()).toBe('hub-tok');
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(new URLSearchParams(String(init.body)).get('resource')).toBe(ORCHESTRATION_RESOURCE);
  });

  it('is null, never classical, when the endpoint is not the resource it mints for, and reports it once', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const onMisconfigured = vi.fn();
    const env = {
      ORCHESTRATOR_CLIENT_ID: 'mismatch-client',
      ORCHESTRATOR_CLIENT_SECRET: 'x',
      ORCHESTRATOR_ACCESS_TOKEN: 'classic',
      ORCHESTRATOR_ENDPOINT: 'https://orchestration-dev.civitai.com',
    };

    expect(systemOrchestratorCredential(env, { onMisconfigured })).toBeNull();
    expect(systemOrchestratorCredential(env, { onMisconfigured })).toBeNull();
    expect(onMisconfigured.mock.calls).toEqual([
      [
        {
          endpointOrigin: 'https://orchestration-dev.civitai.com',
          resourceOrigin: new URL(ORCHESTRATION_RESOURCE).origin,
        },
      ],
    ]);
    expect(
      systemOrchestratorCredential(
        { ...env, ORCHESTRATOR_ENDPOINT: undefined },
        { onMisconfigured }
      )
    ).toBeNull();
    expect(onMisconfigured).toHaveBeenLastCalledWith({
      endpointOrigin: null,
      resourceOrigin: new URL(ORCHESTRATION_RESOURCE).origin,
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('falls back to the classical key without the client env, and is null with neither', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);

    expect(
      await systemOrchestratorCredential({
        ORCHESTRATOR_CLIENT_ID: 'only-id',
        ORCHESTRATOR_ACCESS_TOKEN: 'classic',
      })?.token()
    ).toBe('classic');
    expect(systemOrchestratorCredential({})).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('stays classical in ORCHESTRATOR_MODE=dev, even with the client env set', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const credential = systemOrchestratorCredential({
      ORCHESTRATOR_MODE: 'dev',
      ORCHESTRATOR_CLIENT_ID: 'dev-client',
      ORCHESTRATOR_CLIENT_SECRET: 'x',
      ORCHESTRATOR_ACCESS_TOKEN: 'classic',
    });

    expect(credential?.kind).toBe('classic');
    expect(await credential?.token()).toBe('classic');
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('serviceTokenFetch', () => {
  it('sends the token as the bearer, and drops it when the resource answers 401', async () => {
    let mints = 0;
    const sent: (string | null)[] = [];
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url === 'https://auth.test/api/auth/oauth/token')
        return Response.json({ access_token: `t${++mints}`, expires_in: 900 });
      sent.push(request.headers.get('authorization'));
      return new Response(null, { status: sent.length === 1 ? 401 : 200 });
    });
    const source = createServiceTokenSource({ ...input, resource: 'https://fetch.test' });
    const authorized = serviceTokenFetch(() => source);

    expect((await authorized('https://fetch.test/a')).status).toBe(401);
    expect((await authorized('https://fetch.test/a')).status).toBe(200);
    expect(sent).toEqual(['Bearer t1', 'Bearer t2']);
  });

  it('sends the request unchanged with no credential', async () => {
    let sent: Request | undefined;
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      sent = new Request(input, init);
      return new Response(null);
    });

    await serviceTokenFetch(() => null)('https://fetch.test/a', { headers: { 'x-a': '1' } });
    expect(sent?.headers.get('x-a')).toBe('1');
    expect(sent?.headers.has('authorization')).toBe(false);
  });
});
