import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Every call this module makes to the storage resolver must carry the internal
// bearer token: the resolver can be configured to refuse any resolve without it.
// STORAGE_RESOLVER_AUTH is set to a decoy so a regression back to the old Basic
// credential shows up as a wrong header, not a missing one.
vi.mock('~/env/server', () => ({
  env: new Proxy(
    {
      DELIVERY_WORKER_ENDPOINT: 'https://delivery.example.com/',
      DELIVERY_WORKER_TOKEN: 'dw-tok',
      STORAGE_RESOLVER_ENDPOINT: 'https://resolver.example.com',
      STORAGE_RESOLVER_AUTH: 'decoy-user:decoy-pass',
      STORAGE_RESOLVER_INTERNAL_TOKEN: 'resolver-bearer-7c1d',
      S3_UPLOAD_ENDPOINT: 'https://abcd1234.r2.cloudflarestorage.com',
      S3_UPLOAD_B2_ENDPOINT: 'https://s3.us-west-004.backblazeb2.com',
      LOGGING: [],
    } as Record<string, unknown>,
    {
      get(target, prop: string) {
        if (prop in target) return target[prop];
        return undefined;
      },
    }
  ),
}));

import { getDownloadUrl, getDownloadUrlByFileId, resolveDownloadUrl } from '../delivery-worker';

const BEARER = 'Bearer resolver-bearer-7c1d';

const OK = {
  ok: true,
  json: async () => ({ url: 'https://example/ok', urlExpiryDate: '2030-01-01T00:00:00.000Z' }),
} as unknown as Response;
const NOT_FOUND = { ok: false, status: 404, statusText: 'Not Found', text: async () => 'nope' };

type Call = { url: string; headers: Record<string, string> };
const calls = (fetchMock: ReturnType<typeof vi.fn>): Call[] =>
  fetchMock.mock.calls.map(([url, init]) => ({
    url: String(url),
    headers: (init?.headers ?? {}) as Record<string, string>,
  }));
const resolverCalls = (fetchMock: ReturnType<typeof vi.fn>) =>
  calls(fetchMock).filter((c) => c.url.startsWith('https://resolver.example.com/'));

describe('resolver calls carry the internal bearer token', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['no options', undefined],
    ['direct: false', { caller: 'download-route', actor: 'user', direct: false }],
    ['direct: true', { caller: 'download-route', actor: 'user', direct: true }],
  ] as const)('POST /resolve with %s', async (_label, options) => {
    fetchMock.mockResolvedValue(OK);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await getDownloadUrlByFileId(42, 'model.safetensors', options as any);

    const [call] = calls(fetchMock);
    expect(call.url).toBe('https://resolver.example.com/resolve');
    expect(call.headers.Authorization).toBe(BEARER);
  });

  it('resolveDownloadUrl sends it on the resolver leg', async () => {
    fetchMock.mockResolvedValue(OK);
    await resolveDownloadUrl(42, 's3://bucket/key.safetensors', undefined, {
      caller: 'download-route',
      actor: 'anon',
    });

    const sent = resolverCalls(fetchMock);
    expect(sent.map((c) => c.url)).toEqual(['https://resolver.example.com/resolve']);
    expect(sent[0].headers.Authorization).toBe(BEARER);
  });

  it('POST /resolve-attachment (moved-attachment fallback) sends it', async () => {
    // Two delivery-worker key candidates 404, then the resolver answers.
    fetchMock
      .mockResolvedValueOnce(NOT_FOUND)
      .mockResolvedValueOnce(NOT_FOUND)
      .mockResolvedValueOnce(OK);
    await getDownloadUrl('https://bucket.example/attachments/a%20b.pdf', 'a b.pdf');

    const sent = resolverCalls(fetchMock);
    expect(sent.map((c) => c.url)).toEqual(['https://resolver.example.com/resolve-attachment']);
    expect(sent[0].headers.Authorization).toBe(BEARER);
  });

  it('never sends the Basic credential to the resolver', async () => {
    fetchMock.mockResolvedValue(OK);
    await getDownloadUrlByFileId(42, undefined, { caller: 'vault', actor: 'user' });

    for (const c of resolverCalls(fetchMock)) {
      expect(c.headers.Authorization ?? '').not.toMatch(/^Basic /);
    }
  });
});
