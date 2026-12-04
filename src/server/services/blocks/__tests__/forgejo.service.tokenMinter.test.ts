import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The internal token-minter client: isForgejoTokenMinterConfigured (which path
 * dev tokens take) and mintForgejoUserTokenViaMinter (the request it sends and
 * how each answer surfaces to callers).
 *
 * global.fetch is stubbed; the env object is mutable per test so the
 * configured / unconfigured cases share one module mock.
 */

const { mockEnv } = vi.hoisted(() => ({
  mockEnv: {
    FORGEJO_BASE_URL: 'https://forgejo.example',
    FORGEJO_ADMIN_TOKEN: 'admin-tok-test',
    FORGEJO_API_TIMEOUT_MS: 15000,
    FORGEJO_COMMIT_TIMEOUT_MS: 120000,
    FORGEJO_TOKEN_MINTER_URL: undefined as string | undefined,
    FORGEJO_TOKEN_MINTER_SECRET: undefined as string | undefined,
  },
}));

vi.mock('~/env/server', () => ({ env: mockEnv }));

const MINTER_URL = 'https://minter.example/';
const MINTER_SECRET = 'unit-minter-shared-value';

type FetchCall = { url: string; init?: RequestInit };
let calls: FetchCall[];
let fetchImpl: (url: string, init?: RequestInit) => Promise<Response>;

function respond(status: number, body: unknown) {
  fetchImpl = async () =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
}

beforeEach(() => {
  calls = [];
  fetchImpl = async () => {
    throw new Error('fetch mock: no response configured');
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: URL | string, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return fetchImpl(String(url), init);
    })
  );
  mockEnv.FORGEJO_TOKEN_MINTER_URL = MINTER_URL;
  mockEnv.FORGEJO_TOKEN_MINTER_SECRET = MINTER_SECRET;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

const mintArgs = { username: 'dev-42', name: 'civitai-git-push', scopes: ['write:repository'] };

describe('isForgejoTokenMinterConfigured', () => {
  it('is true only when BOTH the minter URL and secret are set', async () => {
    const { isForgejoTokenMinterConfigured } = await import('../forgejo.service');
    expect(isForgejoTokenMinterConfigured()).toBe(true);

    mockEnv.FORGEJO_TOKEN_MINTER_SECRET = undefined;
    expect(isForgejoTokenMinterConfigured()).toBe(false);

    mockEnv.FORGEJO_TOKEN_MINTER_SECRET = MINTER_SECRET;
    mockEnv.FORGEJO_TOKEN_MINTER_URL = undefined;
    expect(isForgejoTokenMinterConfigured()).toBe(false);

    mockEnv.FORGEJO_TOKEN_MINTER_SECRET = '';
    mockEnv.FORGEJO_TOKEN_MINTER_URL = '';
    expect(isForgejoTokenMinterConfigured()).toBe(false);
  });
});

describe('mintForgejoUserTokenViaMinter', () => {
  it('POSTs {username,name,scopes} to <url>/mint with X-Minter-Secret and returns the token', async () => {
    const { mintForgejoUserTokenViaMinter } = await import('../forgejo.service');
    respond(200, { token: 'minted-by-minter-abcdefgh' });

    const token = await mintForgejoUserTokenViaMinter(mintArgs);
    expect(token).toBe('minted-by-minter-abcdefgh');

    expect(calls).toHaveLength(1);
    // The base URL's trailing slash is not doubled.
    expect(calls[0].url).toBe('https://minter.example/mint');
    expect(calls[0].init?.method).toBe('POST');
    const headers = calls[0].init?.headers as Record<string, string>;
    expect(headers['X-Minter-Secret']).toBe(MINTER_SECRET);
    // Neither the admin token nor a Basic password goes to the minter.
    expect(headers['Authorization']).toBeUndefined();
    expect(JSON.parse(calls[0].init!.body as string)).toEqual({
      username: 'dev-42',
      name: 'civitai-git-push',
      scopes: ['write:repository'],
    });
  });

  it('rejects on 401 (wrong secret) without echoing the secret', async () => {
    const { mintForgejoUserTokenViaMinter } = await import('../forgejo.service');
    // A minter that echoes the header back: the secret must still not reach the message.
    respond(401, { error: 'unauthorized', got: MINTER_SECRET });
    const err = await mintForgejoUserTokenViaMinter(mintArgs).then(
      () => null,
      (e: Error) => e
    );
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toMatch(/^Forgejo token minter 401/);
    expect(err!.message).not.toContain(MINTER_SECRET);
    expect(err!.message).toContain('[redacted]');
  });

  it('rejects on 400 (username refused by the minter)', async () => {
    const { mintForgejoUserTokenViaMinter } = await import('../forgejo.service');
    respond(400, { error: 'bad username' });
    await expect(mintForgejoUserTokenViaMinter(mintArgs)).rejects.toThrow(
      /^Forgejo token minter 400.*bad username/
    );
  });

  it('rejects on 5xx (mint failure)', async () => {
    const { mintForgejoUserTokenViaMinter } = await import('../forgejo.service');
    respond(502, { error: 'mint failed' });
    await expect(mintForgejoUserTokenViaMinter(mintArgs)).rejects.toThrow(
      /^Forgejo token minter 502/
    );
  });

  it('propagates a network error unchanged (as the password path does)', async () => {
    const { mintForgejoUserTokenViaMinter } = await import('../forgejo.service');
    const netErr = new TypeError('fetch failed');
    fetchImpl = async () => {
      throw netErr;
    };
    await expect(mintForgejoUserTokenViaMinter(mintArgs)).rejects.toBe(netErr);
  });

  it('rejects a 200 that carries no token', async () => {
    const { mintForgejoUserTokenViaMinter } = await import('../forgejo.service');
    respond(200, { sha1: 'wrong-field-1a2b' });
    await expect(mintForgejoUserTokenViaMinter(mintArgs)).rejects.toThrow(/no token/);
  });

  it('rejects a 200 with a non-JSON body', async () => {
    const { mintForgejoUserTokenViaMinter } = await import('../forgejo.service');
    respond(200, 'not json at all');
    await expect(mintForgejoUserTokenViaMinter(mintArgs)).rejects.toThrow(/non-JSON/);
  });

  it('throws before any request when the minter is not configured', async () => {
    const { mintForgejoUserTokenViaMinter } = await import('../forgejo.service');
    mockEnv.FORGEJO_TOKEN_MINTER_SECRET = undefined;
    await expect(mintForgejoUserTokenViaMinter(mintArgs)).rejects.toThrow(/not configured/);
    expect(calls).toHaveLength(0);
  });
});
