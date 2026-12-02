import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';
import type * as AuthSession from '~/server/auth/get-server-auth-session';
import type * as S3Utils from '~/utils/s3-utils';
import type * as HttpErrors from '~/server/prom/http-errors';
import type * as StorageResolver from '~/server/services/storage-resolver';
import type * as ImageUploadAction from '~/server/services/image-upload-action.service';

// The two presign routes hand the client a server-minted key; each must record the
// upload-request IP against that key, since the key is what later becomes `Image.url`.

const m = vi.hoisted(() => ({
  session: vi.fn(),
  customPut: vi.fn(),
  multipartPut: vi.fn(),
  track: vi.fn(),
}));

vi.mock('~/server/auth/get-server-auth-session', async (importOriginal) => ({
  ...(await importOriginal<typeof AuthSession>()),
  getServerAuthSession: m.session,
}));
vi.mock('~/utils/s3-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof S3Utils>()),
  getImageUploadBackend: vi.fn(async () => ({ s3: null, bucket: 'b', backend: 'backblaze' })),
  getCustomPutUrl: m.customPut,
  getMultipartPutUrl: m.multipartPut,
}));
vi.mock('~/server/prom/http-errors', async (importOriginal) => ({
  ...(await importOriginal<typeof HttpErrors>()),
  instrumentApiResponse: vi.fn(),
}));
vi.mock('~/server/services/storage-resolver', async (importOriginal) => ({
  ...(await importOriginal<typeof StorageResolver>()),
  registerMediaLocation: vi.fn(),
}));
vi.mock('~/server/services/image-upload-action.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ImageUploadAction>()),
  trackImageUpload: m.track,
}));

import imageUpload from '~/pages/api/v1/image-upload';
import imageUploadMultipart from '~/pages/api/v1/image-upload/multipart';
import { UPLOAD_KEY_UNRECORDED_MESSAGE } from '~/server/services/image-url-ownership';
import { logToAxiom } from '~/server/logging/client';

function makeRes() {
  const res = {
    statusCode: 0,
    body: {} as Record<string, string>,
    headers: {} as Record<string, string>,
    setHeader(k: string, v: string) {
      this.headers[k] = v;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload as Record<string, string>;
      return this;
    },
  };
  return res as unknown as NextApiResponse & typeof res;
}

beforeEach(() => {
  vi.clearAllMocks();
  setEnv({ UPLOAD_KEY_REFUSE_UNRECORDED: false });
  m.session.mockResolvedValue({ user: { id: 7, bannedAt: null } });
  m.customPut.mockImplementation(async (bucket: string, key: string) => ({
    url: 'https://put',
    bucket,
    key,
  }));
  m.multipartPut.mockImplementation(async (key: string) => ({
    urls: [],
    bucket: 'b',
    key,
    uploadId: 'u',
    chunkSize: 1,
  }));
});

describe('image upload presign routes', () => {
  it('/api/v1/image-upload records the key it hands back', async () => {
    const req = {} as NextApiRequest;
    const res = makeRes();

    await imageUpload(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.id).toEqual(expect.any(String));
    expect(m.track).toHaveBeenCalledExactlyOnceWith(req, res, res.body.id, 7);
    expect(redisMock.redis.set).toHaveBeenCalledExactlyOnceWith(
      `system:upload-key-owner:${res.body.id}`,
      '7',
      { EX: 30 * 24 * 60 * 60 }
    );
  });

  it('/api/v1/image-upload/multipart records the key it hands back', async () => {
    const req = { body: { size: 10, filename: 'a.png' } } as NextApiRequest;
    const res = makeRes();

    await imageUploadMultipart(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.key).toEqual(expect.any(String));
    expect(m.track).toHaveBeenCalledExactlyOnceWith(req, res, res.body.key, 7);
    expect(redisMock.redis.set).toHaveBeenCalledExactlyOnceWith(
      `system:upload-key-owner:${res.body.key}`,
      '7',
      { EX: 30 * 24 * 60 * 60 }
    );
  });

  const failEveryWrite = () =>
    redisMock.redis.set
      .mockRejectedValueOnce(new Error('down'))
      .mockRejectedValueOnce(new Error('down'))
      .mockRejectedValueOnce(new Error('down'));

  it.each([
    ['/api/v1/image-upload', imageUpload, 'id'],
    ['/api/v1/image-upload/multipart', imageUploadMultipart, 'key'],
  ])(
    '%s still hands out a key whose issue record could not be written, by default',
    async (_, route, field) => {
      failEveryWrite();
      const req = { body: { size: 10 } } as NextApiRequest;
      const res = makeRes();
      await route(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body[field]).toEqual(expect.any(String));
      expect(redisMock.redis.set).toHaveBeenCalledTimes(3);
      // The request log is then the save's only proof, so it must name the caller.
      expect(m.track).toHaveBeenCalledExactlyOnceWith(req, res, res.body[field], 7);
    }
  );

  it.each([
    ['/api/v1/image-upload', imageUpload],
    ['/api/v1/image-upload/multipart', imageUploadMultipart],
  ])(
    '%s hands out no key whose issue record could not be written, when refusing is on',
    async (_, route) => {
      setEnv({ UPLOAD_KEY_REFUSE_UNRECORDED: true });
      failEveryWrite();
      const res = makeRes();
      await route({ body: { size: 10 } } as NextApiRequest, res);

      expect(res.statusCode).toBe(503);
      expect(res.headers['Retry-After']).toBe('2');
      expect(res.body).toEqual({ error: UPLOAD_KEY_UNRECORDED_MESSAGE });
      expect(m.customPut).not.toHaveBeenCalled();
      expect(m.multipartPut).not.toHaveBeenCalled();
      expect(m.track).not.toHaveBeenCalled();
    }
  );

  it('hands out the key once a write that failed is retried', async () => {
    redisMock.redis.set.mockRejectedValueOnce(new Error('blip'));
    const res = makeRes();
    await imageUpload({} as NextApiRequest, res);

    expect(res.statusCode).toBe(200);
    expect(redisMock.redis.set).toHaveBeenCalledTimes(2);
    expect(redisMock.redis.set).toHaveBeenLastCalledWith(
      `system:upload-key-owner:${res.body.id}`,
      '7',
      { EX: 30 * 24 * 60 * 60 }
    );
  });

  it('records nothing for a caller it refuses', async () => {
    m.session.mockResolvedValue(null);

    await imageUpload({} as NextApiRequest, makeRes());
    await imageUploadMultipart({ body: {} } as NextApiRequest, makeRes());

    expect(m.track).not.toHaveBeenCalled();
    expect(redisMock.redis.set).not.toHaveBeenCalled();
  });
});

/** The content-type events the routes logged, without the per-call key and user. */
const contentTypeEvents = () =>
  vi
    .mocked(logToAxiom)
    .mock.calls.map(([e]) => e as Record<string, unknown>)
    .filter((e) => e.name === 'upload-content-type')
    .map((e) => e.payload as Record<string, unknown>)
    .map(({ route, reason, declared, derived, stored }) => ({
      route,
      reason,
      declared,
      derived,
      stored,
    }));

describe('upload content-type allowlist (log-only)', () => {
  const multipart = async (body: Record<string, unknown>) => {
    const res = makeRes();
    await imageUploadMultipart({ body: { size: 10, ...body } } as NextApiRequest, res);
    return { res, mimeType: m.multipartPut.mock.lastCall?.[4] };
  };

  it('multipart: an unlisted type is logged and still accepted unchanged', async () => {
    const { res, mimeType } = await multipart({ mimeType: 'text/html', filename: 'a.png' });
    expect(res.statusCode).toBe(200);
    expect(mimeType).toBe('text/html');
    expect(contentTypeEvents()).toEqual([
      {
        route: 'multipart',
        reason: 'unlisted',
        declared: 'text/html',
        derived: undefined,
        stored: 'text/html',
      },
    ]);
  });

  it.each(['image/png', 'image/gif', 'video/mp4'])(
    'multipart: %s is accepted with no log',
    async (type) => {
      const { res, mimeType } = await multipart({ mimeType: type, filename: 'a.bin' });
      expect(res.statusCode).toBe(200);
      expect(mimeType).toBe(type);
      expect(contentTypeEvents()).toEqual([]);
    }
  );

  it('multipart: an empty mimeType falls back to the file extension', async () => {
    const { mimeType } = await multipart({ mimeType: '', filename: 'a.webp' });
    expect(mimeType).toBe('image/webp');
    expect(contentTypeEvents()).toEqual([]);
  });

  const presign = async (body?: Record<string, unknown>) => {
    const res = makeRes();
    await imageUpload({ body } as NextApiRequest, res);
    expect(res.statusCode).toBe(200);
    return m.customPut.mock.lastCall?.[3];
  };

  it('presign: signs a client-sent listed type, with a one hour lifetime', async () => {
    expect(await presign({ contentType: 'image/png', filename: 'a.png' })).toEqual({
      expiresIn: 3600,
      contentType: 'image/png',
    });
    expect(contentTypeEvents()).toEqual([]);
  });

  // 🔴 Today's browser bundles send a filename and no contentType. Signing the type derived from
  // that filename would make their PUT (sent with whatever Content-Type the browser picks) fail.
  it('presign: never signs a type derived from the filename', async () => {
    expect(await presign({ filename: 'a.png' })).toEqual({
      expiresIn: 3600,
      contentType: undefined,
    });
    expect(await presign()).toEqual({ expiresIn: 3600, contentType: undefined });
  });

  it('presign: an unlisted sent type is logged and not signed', async () => {
    expect((await presign({ contentType: 'text/html' }))?.contentType).toBeUndefined();
    expect(contentTypeEvents()).toEqual([
      {
        route: 'presign',
        reason: 'unlisted',
        declared: 'text/html',
        derived: undefined,
        stored: undefined,
      },
    ]);
  });

  it('presign: an extension naming an Object.prototype key derives no type', async () => {
    await presign({ contentType: 'image/png', filename: 'a.constructor' });
    expect(contentTypeEvents()).toEqual([]);
  });

  it('presign: a sent type that disagrees with the filename is logged; the sent one is signed', async () => {
    expect((await presign({ contentType: 'image/png', filename: 'a%20b.jpg' }))?.contentType).toBe(
      'image/png'
    );
    expect(contentTypeEvents()).toEqual([
      {
        route: 'presign',
        reason: 'mismatch',
        declared: 'image/png',
        derived: 'image/jpeg',
        stored: undefined,
      },
    ]);
  });
});
