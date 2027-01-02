import { createServer } from 'http';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import type { NextApiRequest, NextApiResponse } from 'next';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { resetEnv, setEnv } from '~/__tests__/mocks/env.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';

vi.mock('@civitai/next-axiom', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  withAxiom: (handler: unknown) => handler,
}));

const handler = (await import('~/server/api-routes/admin/stored-image-status')).default;
const { getStoredImageStatus } = await import('~/server/utils/stored-image-probe');

const TOKEN = 't'.repeat(40);
const MD5 = '0123456789abcdef0123456789abcdef';
const MODIFIED = 'Tue, 05 Mar 2024 10:00:00 GMT';
const CONTENT = 'picture-content';

type Answer = { status: number; headers?: Record<string, string>; errorCode?: string };
type Stored = { head: Answer | 'hang'; get?: Answer | 'hang' };

const errorCode = (status: number, code: string) => ({ status, errorCode: code });
const file = (length: number, etag?: string) => ({
  status: 200,
  headers: {
    'content-length': String(length),
    'last-modified': MODIFIED,
    ...(etag ? { etag } : {}),
  },
});

const store: Record<string, Stored> = {
  present: { head: file(1234, `"${MD5}"`) },
  multipart: { head: file(1234, `"${MD5}-3"`) },
  'no-etag': { head: file(1234) },
  empty: { head: file(0, `"${MD5}"`) },
  missing: { head: errorCode(404, ''), get: errorCode(404, 'NoSuchKey') },
  'wrong-bucket': { head: errorCode(404, ''), get: errorCode(404, 'NoSuchBucket') },
  'not-an-s3-answer': { head: errorCode(404, ''), get: { status: 404 } },
  'back-on-second-look': { head: errorCode(404, ''), get: { status: 206 } },
  'fails-on-second-look': { head: errorCode(404, ''), get: errorCode(503, 'SlowDown') },
  'wrong-login': { head: errorCode(403, ''), get: errorCode(403, 'InvalidAccessKeyId') },
  failing: { head: errorCode(500, ''), get: errorCode(500, 'InternalError') },
  hanging: { head: 'hang' },
  'hangs-on-second-look': { head: errorCode(404, ''), get: 'hang' },
};

let server: Server;
const requests: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const key = req.url!.split('?')[0].split('/').pop()!;
    requests.push(`${req.method} ${key}`);
    const answer = req.method === 'HEAD' ? store[key].head : store[key].get!;
    if (answer === 'hang') return;
    res.writeHead(answer.status, answer.headers);
    if (req.method === 'HEAD') return res.end();
    if (answer.errorCode)
      return res.end(`<Error><Code>${answer.errorCode}</Code><Message>x</Message></Error>`);
    res.end(answer.status === 206 ? CONTENT : '404 page not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
});

beforeEach(() => {
  resetEnv();
  setEnv({
    STORED_IMAGE_STATUS_TOKEN: TOKEN,
    S3_IMAGE_B2_ENDPOINT: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    S3_IMAGE_B2_ACCESS_KEY: 'id',
    S3_IMAGE_B2_SECRET_KEY: 'secret',
    S3_IMAGE_B2_BUCKET: 'images',
  });
  loggingMock.logToAxiom.mockClear();
  requests.length = 0;
});

async function call({
  body,
  token = TOKEN,
  method = 'POST',
}: {
  body?: unknown;
  token?: string;
  method?: string;
}) {
  const sent: { status: number; body: { images: Record<string, unknown>[] } } = {
    status: 200,
    body: { images: [] },
  };
  const res = {
    statusCode: 200,
    headersSent: false,
    on: () => res,
    once: () => res,
    setHeader: () => res,
    status(code: number) {
      res.statusCode = sent.status = code;
      return res;
    },
    json(value: typeof sent.body) {
      sent.body = value;
      res.headersSent = true;
      return res;
    },
  };
  const req = {
    method,
    url: '/api/admin/stored-image-status',
    query: {},
    body,
    socket: { remoteAddress: '10.0.0.9' },
    headers: { 'x-admin-token': token },
  };
  await (handler as unknown as (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>)(
    req as unknown as NextApiRequest,
    res as unknown as NextApiResponse
  );
  return sent;
}

const names = Object.keys(store);
const idOf = (key: string) => names.indexOf(key) + 1;

function rowsInDb(...rows: { id: number; url: string }[]) {
  dbMock.dbRead.image.findMany.mockImplementation((async (args: {
    where: { id: { in: number[] } };
  }) => rows.filter((row) => args.where.id.in.includes(row.id))) as never);
}

async function statusOf(key: string) {
  rowsInDb({ id: idOf(key), url: key });
  const { body } = await call({ body: { imageIds: [idOf(key)] } });
  const { id, ...rest } = body.images[0];
  expect(id).toBe(idOf(key));
  return rest;
}

describe('POST /api/admin/stored-image-status', () => {
  it('reports size, date and ETag of a stored image', async () => {
    expect(await statusOf('present')).toEqual({
      status: 'present',
      size: 1234,
      lastModified: '2024-03-05T10:00:00.000Z',
      etag: { value: MD5, kind: 'md5' },
    });
  });

  it('does not call a multipart ETag an md5, and gives null when there is none', async () => {
    expect((await statusOf('multipart')).etag).toEqual({ value: `${MD5}-3`, kind: 'other' });
    expect((await statusOf('no-etag')).etag).toBeNull();
  });

  it('reports absent once the store names the key as missing', async () => {
    expect(await statusOf('missing')).toEqual({ status: 'absent' });
    expect(requests).toEqual(['HEAD missing', 'GET missing']);
  });

  it.each([
    'wrong-bucket',
    'not-an-s3-answer',
    'back-on-second-look',
    'fails-on-second-look',
    'wrong-login',
    'failing',
  ])('reports unknown, not absent: %s', async (key) => {
    expect(await statusOf(key)).toEqual({ status: 'unknown', reason: 'storage-unavailable' });
  });

  // The S3 client gives up by itself after much longer, so the limit here is part of the test.
  it.each(['hanging', 'hangs-on-second-look'])(
    'reports unknown soon after its time limit: %s',
    async (key) => {
      expect(await getStoredImageStatus(key, { timeoutMs: 100 })).toEqual({
        status: 'unknown',
        reason: 'storage-unavailable',
      });
    },
    1000
  );

  it('reports unknown for an empty file', async () => {
    expect(await statusOf('empty')).toEqual({ status: 'unknown', reason: 'empty-file' });
  });

  it('answers every id asked for, in order, including ones it cannot look up', async () => {
    rowsInDb(
      { id: 1, url: 'present' },
      { id: 2, url: 'https://example.com/a.png' },
      { id: 3, url: 'missing' }
    );
    const { status, body } = await call({ body: { imageIds: [3, 99, 2, 1, 3] } });
    expect(status).toBe(200);
    expect(body.images).toEqual([
      { id: 3, status: 'absent' },
      { id: 99, status: 'unknown', reason: 'image-not-found' },
      { id: 2, status: 'unknown', reason: 'not-a-storage-key' },
      expect.objectContaining({ id: 1, status: 'present' }),
      { id: 3, status: 'absent' },
    ]);
  });

  it('keeps the storage key, links and content out of the answer, and the ETag out of the logs', async () => {
    const urls = ['present', 'back-on-second-look', 'https://example.com/a.png'];
    rowsInDb(...urls.map((url, i) => ({ id: i + 1, url })));
    const { body } = await call({ body: { imageIds: [1, 2, 3] } });

    const answer = JSON.stringify(body.images.map(({ status: _status, ...rest }) => rest));
    const logs = JSON.stringify(loggingMock.logToAxiom.mock.calls);
    expect(logs).toContain('stored-image-status');
    for (const hidden of [...urls, CONTENT, 'http']) expect(answer).not.toContain(hidden);
    for (const hidden of ['back-on-second-look', 'example.com', CONTENT, MD5])
      expect(logs).not.toContain(hidden);
  });

  it('refuses more than 25 ids instead of cutting the list', async () => {
    rowsInDb();
    const ids = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
    expect((await call({ body: { imageIds: ids(26) } })).status).toBe(400);
    const { status, body } = await call({ body: { imageIds: ids(25) } });
    expect(status).toBe(200);
    expect(body.images).toHaveLength(25);
  });

  it('refuses a wrong token, and every call while the token is unset', async () => {
    rowsInDb({ id: 1, url: 'present' });
    const body = { imageIds: [1] };
    expect((await call({ body, token: 'w'.repeat(40) })).status).toBe(401);
    setEnv({ STORED_IMAGE_STATUS_TOKEN: undefined });
    expect((await call({ body })).status).toBe(404);
    expect(requests).toEqual([]);
  });
});
