import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ loadAuthEnv: vi.fn() }));
vi.mock('../env', () => ({ loadAuthEnv: h.loadAuthEnv }));

import { createServiceTokenSource, mintServiceToken, ServiceTokenError } from '../service-token';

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
