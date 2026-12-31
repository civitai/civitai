import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ loadAuthEnv: vi.fn() }));
vi.mock('../env', () => ({ loadAuthEnv: h.loadAuthEnv }));

import {
  createServiceTokenSource,
  mintServiceToken,
  ORCHESTRATION_RESOURCE,
  sendWithServiceToken,
  serviceTokenFetch,
  ServiceTokenError,
  ServiceTokenUnavailableError,
  signedSignalUrl,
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

  it('ignores a rejection of a token it has already replaced', async () => {
    const t = setup(900);
    await t.source.token();
    t.source.invalidate('tok-1');
    expect(await t.source.token()).toBe('tok-2');

    t.at(40_000);
    t.source.invalidate('tok-1');
    expect(await t.source.token()).toBe('tok-2');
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

  it('does not keep a failed mint: a call after the backoff tries again', async () => {
    let clock = 0;
    const mint = vi
      .fn()
      .mockRejectedValueOnce(new ServiceTokenError(503))
      .mockResolvedValueOnce({ accessToken: 'tok', expiresIn: 900 });
    const source = createServiceTokenSource(input, { mint, now: () => clock });

    await expect(source.token()).rejects.toBeInstanceOf(ServiceTokenError);
    clock = 5_000;
    expect(await source.token()).toBe('tok');
  });

  it('backs off after a failed mint: rethrows without minting, doubling to 60 s, reset by a success', async () => {
    let clock = 0;
    const refused = new ServiceTokenError(503);
    let fail = true;
    const mint = vi.fn(async () => {
      if (fail) throw refused;
      return { accessToken: 'tok', expiresIn: 900 };
    });
    const source = createServiceTokenSource(input, { mint, now: () => clock });
    const failsAt = async (at: number) => {
      clock = at;
      await expect(source.token()).rejects.toBe(refused);
    };

    await failsAt(0); // mint 1 fails: 5 s
    await failsAt(4_999);
    await failsAt(5_000); // mint 2: 10 s
    await failsAt(14_999);
    await failsAt(15_000); // mint 3: 20 s
    await failsAt(35_000); // mint 4: 40 s
    await failsAt(75_000); // mint 5: 60 s (capped)
    await failsAt(134_999);
    expect(mint).toHaveBeenCalledTimes(5);
    await failsAt(135_000); // mint 6: still 60 s
    await failsAt(194_999);
    expect(mint).toHaveBeenCalledTimes(6);

    fail = false;
    clock = 195_000;
    expect(await source.token()).toBe('tok');
    fail = true;
    clock = 195_000 + 600_001; // past two thirds: must mint, fails, back to 5 s
    await expect(source.token()).rejects.toBe(refused);
    await failsAt(195_000 + 600_001 + 4_999);
    expect(mint).toHaveBeenCalledTimes(8);
    await failsAt(195_000 + 600_001 + 5_000);
    expect(mint).toHaveBeenCalledTimes(9);
  });

  it('does not spend the forced-mint window on a mint the backoff refuses', async () => {
    let clock = 0;
    let fail = false;
    let minted = 0;
    const mint = vi.fn(async () => {
      if (fail) throw new ServiceTokenError(503);
      return { accessToken: `tok-${++minted}`, expiresIn: 900 };
    });
    const source = createServiceTokenSource(input, {
      mint,
      now: () => clock,
      onRefreshError: () => {},
    });

    expect(await source.token()).toBe('tok-1');
    fail = true;
    clock = 300_000; // background refresh fails: backoff until 305 s
    await source.token();
    await new Promise((resolve) => setImmediate(resolve));
    source.invalidate();
    clock = 301_000;
    await expect(source.token()).rejects.toBeInstanceOf(ServiceTokenError);
    fail = false;
    clock = 305_000; // backoff over, well inside 30 s of the refused attempt
    expect(await source.token()).toBe('tok-2');
  });

  it('reports a failing background refresh once per failure streak, and keeps serving', async () => {
    let clock = 0;
    let fail = false;
    let minted = 0;
    const mint = vi.fn(async () => {
      if (fail) throw new ServiceTokenError(503);
      return { accessToken: `tok-${++minted}`, expiresIn: 900 };
    });
    const onRefreshError = vi.fn();
    const source = createServiceTokenSource(input, { mint, now: () => clock, onRefreshError });
    const settle = () => new Promise((resolve) => setImmediate(resolve));

    expect(await source.token()).toBe('tok-1');
    fail = true;
    for (const at of [300_000, 306_000, 400_000]) {
      clock = at; // inside the refresh window: served, refreshed in the background
      expect(await source.token()).toBe('tok-1');
      await settle();
    }
    expect(onRefreshError).toHaveBeenCalledTimes(1);

    fail = false;
    clock = 500_000;
    await source.token();
    await settle();
    expect(await source.token()).toBe('tok-2');
    fail = true;
    clock = 500_000 + 300_000;
    await source.token();
    await settle();
    expect(onRefreshError).toHaveBeenCalledTimes(2);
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

  it('mints for the in-cluster orchestrator address too', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({ access_token: 'hub-tok', token_type: 'Bearer', expires_in: 900 })
      )
    );
    const credential = systemOrchestratorCredential({
      ORCHESTRATOR_CLIENT_ID: 'in-cluster-client',
      ORCHESTRATOR_CLIENT_SECRET: 'x',
      ORCHESTRATOR_ENDPOINT: 'http://orchestration-api.orchestration-poc.svc.cluster.local:8080',
    });

    expect(credential?.kind).toBe('service');
    expect(await credential?.token()).toBe('hub-tok');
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

  it('uses the shared service client only once ORCHESTRATOR_RESOURCE is set, and mints for it', async () => {
    const fetch = vi.fn(async () =>
      Response.json({ access_token: 'hub-tok', token_type: 'Bearer', expires_in: 900 })
    );
    vi.stubGlobal('fetch', fetch);
    const env = {
      SERVICE_CLIENT_ID: 'shared-client',
      SERVICE_CLIENT_SECRET: 'x',
      ORCHESTRATOR_ACCESS_TOKEN: 'classic',
      ORCHESTRATOR_ENDPOINT: 'https://orchestration.test/',
    };

    expect(systemOrchestratorCredential(env)?.kind).toBe('classic');
    expect(fetch).not.toHaveBeenCalled();

    const credential = systemOrchestratorCredential({
      ...env,
      ORCHESTRATOR_RESOURCE: 'https://orchestration.test',
    });
    expect(credential?.kind).toBe('service');
    expect(await credential?.token()).toBe('hub-tok');
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(new URLSearchParams(String(init.body)).get('resource')).toBe(
      'https://orchestration.test'
    );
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

describe('sendWithServiceToken', () => {
  const credential = (tokens: string[]) => {
    let held = tokens.shift()!;
    const invalidated: (string | undefined)[] = [];
    return {
      invalidated,
      token: async () => held,
      invalidate: async (rejected?: string) => {
        invalidated.push(rejected);
        held = tokens.shift() ?? held;
      },
    };
  };
  const refusing = (accepted?: string) =>
    vi.fn(async (token: string) => new Response(null, { status: token === accepted ? 200 : 401 }));

  it('sends once more with the replacement after a 401, naming the token refused', async () => {
    const source = credential(['a', 'b']);
    const send = refusing('b');

    expect((await sendWithServiceToken(source, send)).status).toBe(200);
    expect(send.mock.calls.map(([token]) => token)).toEqual(['a', 'b']);
    expect(source.invalidated).toEqual(['a']);
  });

  it('sends at most twice, and reports a refused replacement too', async () => {
    const source = credential(['a', 'b', 'c']);
    const send = refusing();

    expect((await sendWithServiceToken(source, send)).status).toBe(401);
    expect(send).toHaveBeenCalledTimes(2);
    expect(source.invalidated).toEqual(['a', 'b']);
  });

  it('does not resend the refused token when the source has no replacement yet', async () => {
    const source = credential(['a']);
    const send = refusing();

    expect((await sendWithServiceToken(source, send)).status).toBe(401);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('answers the 401 when the source cannot drop the token', async () => {
    const send = refusing();
    const source = {
      token: async () => 'a',
      invalidate: () => Promise.reject(new Error('cache down')),
    };

    expect((await sendWithServiceToken(source, send)).status).toBe(401);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('sends nothing, and says so, when no token can be had', async () => {
    const send = refusing();
    const cause = new Error('hub timeout');

    const error = await sendWithServiceToken(
      { token: () => Promise.reject(cause), invalidate: () => {} },
      send
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ServiceTokenUnavailableError);
    expect((error as Error).cause).toBe(cause);
    expect(send).not.toHaveBeenCalled();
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

  it('names the refused token when it drops it', async () => {
    vi.stubGlobal('fetch', async () => new Response(null, { status: 401 }));
    const invalidate = vi.fn();

    await serviceTokenFetch(() => ({ token: async () => 'tok-1', invalidate }))(
      'https://fetch.test/a'
    );
    expect(invalidate).toHaveBeenCalledWith('tok-1');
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

describe('signedSignalUrl', () => {
  const plain = 'https://signals.test/users/7/signals/workflow-update';
  const client = { SERVICE_CLIENT_ID: 'signals-client', SERVICE_CLIENT_SECRET: 'x' };

  it("asks signals to sign the url with the app's token, once SIGNALS_RESOURCE is set", async () => {
    const signals = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({ url: `${plain}?signature=abc` })
    );
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) =>
      String(input).startsWith('https://auth.test')
        ? Response.json({ access_token: 'hub-tok', token_type: 'Bearer', expires_in: 900 })
        : signals(String(input), init)
    );

    expect(await signedSignalUrl(client, plain)).toBe(plain);
    expect(signals).not.toHaveBeenCalled();

    const env = { ...client, SIGNALS_RESOURCE: 'https://signals.test' };
    expect(await signedSignalUrl(env, plain)).toBe(`${plain}?signature=abc`);
    const [url, init] = signals.mock.calls[0];
    expect(url).toBe(`${plain}/signedUrl`);
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer hub-tok');
  });

  it('hands back the plain url when signals refuses to sign', async () => {
    vi.stubGlobal('fetch', async (input: string | URL | Request) =>
      String(input).startsWith('https://auth.test')
        ? Response.json({ access_token: 'hub-tok', token_type: 'Bearer', expires_in: 900 })
        : new Response(null, { status: 503 })
    );
    const env = { ...client, SIGNALS_RESOURCE: 'https://signals-down.test' };
    expect(await signedSignalUrl(env, plain)).toBe(plain);
  });
});
