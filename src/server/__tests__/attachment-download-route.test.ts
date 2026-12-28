import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ClickhouseClient from '~/server/clickhouse/client';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { envMock } from '~/__tests__/mocks/env.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';

/**
 * An anonymous download of an attachment on a live public article is signed by the delivery worker,
 * unless the attachment names a model file's key.
 */

vi.mock('~/server/clickhouse/client', async (importOriginal) => ({
  ...(await importOriginal<typeof ClickhouseClient>()),
  Tracker: class {
    file = async () => undefined;
  },
}));

const { default: handler } = (await import('~/pages/api/download/attachments/[fileId]')) as {
  default: (req: unknown, res: unknown) => Promise<unknown>;
};

const MODEL_KEY = 'model/40/weights.0123456789abcdef0123456789abcdef.safetensors';
const worker = vi.fn(async () => Response.json({ url: 'https://signed.example.com/x' }));

async function download(url: string) {
  dbMock.dbRead.file.findUnique.mockResolvedValue({
    url,
    name: 'n',
    metadata: {},
    entityId: 7,
    entityType: 'Article',
  } as never);
  const res = {
    statusCode: 200,
    redirected: undefined as string | undefined,
    setHeader: () => undefined,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    send: () => res,
    json: () => res,
    redirect(to: string) {
      res.redirected = to;
      return res;
    },
  };
  await handler(
    { method: 'GET', query: { fileId: '1' }, headers: { host: 'civitai.com' }, url: '/x' },
    res
  );
  return res;
}

beforeEach(() => {
  envMock.set({ UNAUTHENTICATED_DOWNLOAD: true });
  installFakeCacheRedis();
  // No version is weights-locked.
  dbMock.dbRead.$queryRaw.mockResolvedValue([] as never);
  worker.mockClear();
  vi.stubGlobal('fetch', worker);
  dbMock.dbRead.article.findUnique.mockResolvedValue({
    availability: 'Public',
    userId: 10,
    nsfwLevel: 1,
    publishedAt: new Date('2026-01-01'),
    status: 'Published',
    ingestion: 'Scanned',
  } as never);
});

describe('GET /api/download/attachments/[fileId]', () => {
  it("signs a public article's own attachment", async () => {
    const res = await download(
      'https://uploads.example.com/default/10/a.0123456789abcdef0123456789abcdef.pdf'
    );
    expect(res.redirected).toBe('https://signed.example.com/x');
    expect(worker).toHaveBeenCalled();
  });

  it.each([
    ['our storage', `https://s3.us-west-004.backblazeb2.com/civitai-modelfiles/${MODEL_KEY}`],
    ['a foreign host', `https://elsewhere.example.com/${MODEL_KEY}`],
  ])("404s an attachment naming a model file's key on %s, without signing", async (_, url) => {
    const res = await download(url);
    expect(res.statusCode).toBe(404);
    expect(res.redirected).toBeUndefined();
    expect(worker).not.toHaveBeenCalled();
  });
});
