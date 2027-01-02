import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { envMock } from '~/__tests__/mocks/env.mock';

const { mockCfPurge } = vi.hoisted(() => ({ mockCfPurge: vi.fn() }));
vi.mock('cloudflare', () => ({
  default: class {
    zones = { purgeCache: mockCfPurge };
  },
}));

// The client is built when the module loads, from these.
envMock.set({ CF_ZONE_ID: 'zone', CF_API_TOKEN: 'token' });
const { filePurgePrefix, metRateLimit, purgeUrlsOrThrow, CloudflarePurgeBusyError, unpurgedUrls } =
  await import('~/server/cloudflare/client');

/** The client's HTTP error: a status on `statusCode`. */
const httpError = (statusCode: number) =>
  Object.assign(new Error(`Response code ${statusCode}`), { statusCode });
const rateLimited = () => httpError(429);
const urls = Array.from({ length: 250 }, (_, i) => `https://image.example/k/width=${i}/k.jpeg`);
const batches = () => mockCfPurge.mock.calls.map((c) => (c[1] as { files: string[] }).files);

describe('purgeUrlsOrThrow', () => {
  beforeEach(() => {
    mockCfPurge.mockReset().mockResolvedValue({ success: true });
  });

  it('purges every url, in order, in batches', async () => {
    await purgeUrlsOrThrow(urls);
    expect(batches().map((b) => b.length)).toEqual([100, 100, 50]);
    expect(batches().flat()).toEqual(urls);
  });

  it('still purges the later batches when one fails, then throws', async () => {
    mockCfPurge.mockRejectedValueOnce(new Error('429'));
    await expect(purgeUrlsOrThrow(urls)).rejects.toThrow('1 cloudflare purge batch(es) failed');
    expect(batches().flat()).toEqual(urls);
  });

  it('gives up on a batch that never answers, moves on, and fails (not busy)', async () => {
    mockCfPurge.mockImplementationOnce(() => new Promise(() => undefined));
    const error = await purgeUrlsOrThrow(urls, { timeoutMs: 20 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AggregateError);
    expect(error).not.toBeInstanceOf(CloudflarePurgeBusyError);
    expect(batches()).toHaveLength(3);
  });

  it("says why a batch was refused, from Cloudflare's answer", async () => {
    const refused = Object.assign(httpError(400), {
      response: { body: { success: false, errors: [{ code: 1015, message: 'too many files' }] } },
    });
    mockCfPurge.mockRejectedValueOnce(refused);
    await expect(purgeUrlsOrThrow(urls)).rejects.toThrow(/refused: 400 .*too many files/);
  });

  it('stops at a 429 and reports busy', async () => {
    mockCfPurge.mockRejectedValueOnce(rateLimited());
    await expect(purgeUrlsOrThrow(urls)).rejects.toBeInstanceOf(CloudflarePurgeBusyError);
    expect(batches()).toHaveLength(1);
  });

  it('is not busy when any batch failed for another reason', async () => {
    mockCfPurge.mockRejectedValueOnce(httpError(500)).mockRejectedValueOnce(rateLimited());
    const error = await purgeUrlsOrThrow(urls).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AggregateError);
    expect(error).not.toBeInstanceOf(CloudflarePurgeBusyError);
    expect(metRateLimit(error)).toBe(true);
  });

  it('names only the failed batches as unpurged', async () => {
    mockCfPurge.mockResolvedValueOnce({ success: true }).mockRejectedValueOnce(httpError(500));
    const error = await purgeUrlsOrThrow(urls).catch((e: unknown) => e);
    expect(unpurgedUrls(error)).toEqual(urls.slice(100, 200));
  });

  it('names the batches a 429 left unsent as unpurged', async () => {
    mockCfPurge.mockResolvedValueOnce({ success: true }).mockRejectedValueOnce(rateLimited());
    const error = await purgeUrlsOrThrow(urls).catch((e: unknown) => e);
    expect(unpurgedUrls(error)).toEqual(urls.slice(100));
  });
});

describe('purging files by path', () => {
  const file = (name: string) => `https://blobs.example/file/public/${name}`;
  const params = () => mockCfPurge.mock.calls.map((c) => c[1]);

  beforeEach(() => {
    vi.useFakeTimers();
    mockCfPurge.mockReset().mockResolvedValue({ success: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const settle = async <T>(work: Promise<T>) => {
    const result = work.catch((e: unknown) => e);
    await vi.runAllTimersAsync();
    return result;
  };

  it('sends a file as host and path, and any other url as it is', async () => {
    const link = 'https://image.example/k/width=450/k.jpeg';
    await settle(purgeUrlsOrThrow([link, file('A.jpg?v=1')], { filesByPath: true }));
    expect(params()).toEqual([
      { prefixes: ['blobs.example/file/public/A.jpg'] },
      { files: [link] },
    ]);
  });

  const ID = '0123456789ABCDEFGHJKMNPQRS';
  it('sends a file named by its blob id alone as a path', async () => {
    await settle(purgeUrlsOrThrow([file(ID)], { filesByPath: true }));
    expect(params()).toEqual([{ prefixes: [`blobs.example/file/public/${ID}`] }]);
  });

  it.each([
    file(ID.slice(1)),
    file(`${ID}0`),
    file(ID.replace('A', 'a')),
    file(`${ID}/`),
    file(`folder/${ID}`),
    'https://blobs.example',
    'https://blobs.example/',
    'https://blobs.example/file',
    'https://blobs.example/file/public',
    'https://blobs.example/file/public.v1',
    'https://blobs.example/file/public/',
    'https://blobs.example/file/public/?name=A.jpg',
    'https://blobs.example/file/public/#A.jpg',
    'https://blobs.example/file/public/A.jpg/',
    'https://blobs.example/file/public//',
    'https://blobs.example/file//A.jpg',
    'https://blobs.example/file/public/..',
    'https://blobs.example/file/public/%2e%2e/A.jpg',
    'https://blobs.example/file/public/.jpg',
    'https://blobs.example/file/public/A',
    'https://blobs.example/file/public/a\\A.jpg',
    'https://blobs.example/file/public/a%2FA.jpg',
    'https://blobs.example/other/public/A.jpg',
    '/file/public/A.jpg',
  ])('never sends %s as a path', async (url) => {
    expect(filePurgePrefix(url)).toBeNull();
    await settle(purgeUrlsOrThrow([url], { filesByPath: true }));
    expect(params()).toEqual([{ files: [url] }]);
  });

  it('starts requests no closer than the spacing asked for', async () => {
    const startedAt: number[] = [];
    mockCfPurge.mockImplementation(async () => void startedAt.push(Date.now()));
    await settle(
      Promise.all(
        ['A.jpg', 'B', 'C.jpg'].map((n) =>
          purgeUrlsOrThrow([file(n)], { filesByPath: true, spacingMs: 1000 })
        )
      )
    );
    expect(startedAt).toHaveLength(3);
    expect(startedAt[1] - startedAt[0]).toBeGreaterThanOrEqual(1000);
    expect(startedAt[2] - startedAt[1]).toBeGreaterThanOrEqual(1000);
  });

  it('sends paths in batches, each spaced', async () => {
    const startedAt: number[] = [];
    mockCfPurge.mockImplementation(async () => void startedAt.push(Date.now()));
    const many = Array.from({ length: 250 }, (_, i) => file(`${i}.jpg`));
    await settle(purgeUrlsOrThrow(many, { filesByPath: true, spacingMs: 1000 }));
    expect(params().map((p) => (p as { prefixes: string[] }).prefixes.length)).toEqual([
      100, 100, 50,
    ]);
    expect(startedAt[1] - startedAt[0]).toBeGreaterThanOrEqual(1000);
    expect(startedAt[2] - startedAt[1]).toBeGreaterThanOrEqual(1000);
  });

  it('reports what a busy answer left unpurged as full urls', async () => {
    mockCfPurge.mockRejectedValueOnce(rateLimited());
    const error = await settle(purgeUrlsOrThrow([file('A.jpg?v=1')], { filesByPath: true }));
    expect(unpurgedUrls(error)).toEqual([file('A.jpg?v=1')]);
  });
});
