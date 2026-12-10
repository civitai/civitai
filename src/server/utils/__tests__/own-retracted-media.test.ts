import { EventEmitter } from 'events';
import { Writable } from 'stream';
import type { NextApiRequest, NextApiResponse } from 'next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { resetUsageLimitConfigCache } from '~/server/services/usage-limit-config.service';
import type { OwnRetractedMediaDeps } from '~/server/utils/own-retracted-media';

/**
 * `/api/retracted-media/own/[imageId]` around `getOwnRetractedMedia` (which images it serves is
 * pinned in the retracted-media.service tests). Storage is the only boundary mocked.
 */

void loggingMock;

const KEY = '0b9f5a4e-1d2c-4e3f-8a7b-6c5d4e3f2a1b';
const SIGNED = `https://store.test/signed/${KEY}?X-Amz-Signature=secret`;

const getGetUrlByKey = vi.hoisted(() => vi.fn());
vi.mock('~/utils/s3-utils', () => ({
  getImageUploadBackend: async () => ({ s3: {}, bucket: 'media', backend: 'backblaze' }),
  getGetUrlByKey,
}));

const rateLimit = vi.fn<OwnRetractedMediaDeps['rateLimit']>(async () => ({
  allowed,
  retryAfterSeconds: 3,
  count: 601,
}));

const { ownRetractedMediaRateLimit, ownRetractedMediaViewer, serveOwnRetractedMedia } =
  await import('~/server/utils/own-retracted-media');
const { TokenScope } = await import('~/shared/constants/token-scope.constants');

class FakeRes extends Writable {
  statusCode = 200;
  headers: Record<string, string> = {};
  body = '';
  setHeader = (name: string, value: string) => {
    this.headers[name.toLowerCase()] = value;
    return this;
  };
  getHeader = (name: string) => this.headers[name.toLowerCase()];
  status = (code: number) => {
    this.statusCode = code;
    return this;
  };
  json = (value: unknown) => {
    this.body = JSON.stringify(value);
    this.end();
    return this;
  };
  writeHead = (code: number, headers: Record<string, string>) => {
    this.statusCode = code;
    for (const [k, v] of Object.entries(headers)) this.headers[k.toLowerCase()] = v;
    return this;
  };
  _write(chunk: Buffer, _enc: string, done: () => void) {
    this.body += chunk.toString();
    done();
  }
}

const fetchMock = vi.fn();
const readMedia = vi.fn();
const heldFor = vi.fn();
let enabled = true;
let allowed = true;
let viewer = { id: 7, impersonated: false, fullScope: true };

/** How the request was signed in: with it, the viewer is the route's own mapping of it. */
type SignIn = {
  context?: Record<string, unknown>;
  query?: Record<string, string>;
  impersonatedBy?: number;
};

async function call(query: Record<string, string> = { imageId: '9' }, signIn?: SignIn) {
  const req = Object.assign(new EventEmitter(), {
    method: 'GET',
    url: '/api/retracted-media/own/9',
    query: { ...query, ...signIn?.query },
    headers: {},
    ...(signIn?.context ? { context: signIn.context } : {}),
  }) as unknown as NextApiRequest;
  const res = new FakeRes();
  await serveOwnRetractedMedia(req, res as unknown as NextApiResponse, {
    viewer: signIn
      ? ownRetractedMediaViewer(req, { id: 7 }, { impersonatedBy: signIn.impersonatedBy })
      : viewer,
    heldFor,
    enabled: async () => enabled,
    rateLimit,
    readMedia,
  });
  return res;
}

beforeEach(() => {
  vi.clearAllMocks();
  enabled = true;
  allowed = true;
  viewer = { id: 7, impersonated: false, fullScope: true };
  readMedia.mockResolvedValue({
    url: KEY,
    type: 'image',
    mimeType: null,
    postId: 30,
    nsfwLevel: 4,
  });
  heldFor.mockResolvedValue(undefined);
  getGetUrlByKey.mockResolvedValue({ url: SIGNED, bucket: 'media', key: KEY });
  fetchMock.mockImplementation(
    async () =>
      new Response('bytes', {
        status: 200,
        headers: { 'content-type': 'image/png', 'content-length': '5' },
      })
  );
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('serveOwnRetractedMedia', () => {
  it("streams the owner's own image through the server, never naming the storage url", async () => {
    const res = await call();
    expect(readMedia).toHaveBeenCalledWith(9);
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('bytes');
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(JSON.stringify(res.headers)).not.toContain('store.test');
  });

  it('answers as a missing image with the flag off, reading nothing', async () => {
    enabled = false;
    const res = await call();
    expect(res.statusCode).toBe(404);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(readMedia).not.toHaveBeenCalled();
  });

  it('answers as a missing image when the image is not left to this owner', async () => {
    readMedia.mockResolvedValue(null);
    const res = await call();
    expect(res.statusCode).toBe(404);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(getGetUrlByKey).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses over the rate limit and on a failed read, touching no storage', async () => {
    allowed = false;
    const limited = await call();
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBe('3');
    expect(JSON.parse(limited.body)).toEqual({
      error: 'Too many requests',
      rateLimit: {
        id: 'media.own-retracted-reads',
        kind: 'abuse',
        retryAfterSeconds: 3,
        retryAt: expect.any(String),
      },
    });
    expect(readMedia).not.toHaveBeenCalled();
    // A counter that could not be read refuses without naming the owner's limit.
    rateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSeconds: 60, count: undefined });
    expect(JSON.parse((await call()).body).rateLimit).not.toHaveProperty('id');
    allowed = true;
    readMedia.mockRejectedValueOnce(new Error('timeout'));
    expect((await call()).statusCode).toBe(503);
    expect(getGetUrlByKey).not.toHaveBeenCalled();
  });

  it("the route's limiter refuses past the max it is handed, failing closed", async () => {
    try {
      redisMock.redis.ttl.mockResolvedValue(30);
      redisMock.redis.incrBy.mockResolvedValue(5);
      expect(await ownRetractedMediaRateLimit(7)(5)).toEqual({ allowed: true });
      redisMock.redis.incrBy.mockResolvedValue(6);
      expect(await ownRetractedMediaRateLimit(7)(5)).toMatchObject({
        allowed: false,
        retryAfterSeconds: 30,
      });
      expect(redisMock.redis.incrBy).toHaveBeenLastCalledWith(expect.stringContaining(':7'), 1);
      redisMock.redis.incrBy.mockRejectedValue(new Error('down'));
      expect(await ownRetractedMediaRateLimit(7)(5)).toMatchObject({ allowed: false });
    } finally {
      redisMock.redis.incrBy.mockReset();
      redisMock.redis.ttl.mockReset();
    }
  });

  it('counts against the limit the usage-limits row sets', async () => {
    await call();
    expect(rateLimit).toHaveBeenLastCalledWith(600);

    resetUsageLimitConfigCache();
    dbMock.dbRead.keyValue.findUnique.mockResolvedValue({
      value: { version: 1, limits: { 'media.own-retracted-reads': { base: 5 } } },
    } as never);
    try {
      await call();
      expect(rateLimit).toHaveBeenLastCalledWith(5);
    } finally {
      resetUsageLimitConfigCache();
      dbMock.dbRead.keyValue.findUnique.mockResolvedValue(null);
    }
  });

  it('answers a probe with eligibility alone', async () => {
    const res = await call({ imageId: '9', probe: '1' });
    expect(res.statusCode).toBe(204);
    expect(getGetUrlByKey).not.toHaveBeenCalled();
  });

  it('refuses a bad id', async () => {
    expect((await call({ imageId: 'x' })).statusCode).toBe(400);
  });

  const key = (tokenScope: bigint) => ({
    context: { apiKeyId: 1, apiKeyType: 'User', subject: { type: 'apiKey', id: 1 }, tokenScope },
  });

  it('serves a browser session and a full-access key', async () => {
    for (const signIn of [{}, key(TokenScope.Full)]) {
      fetchMock.mockClear();
      expect((await call(undefined, signIn)).statusCode).toBe(200);
    }
    expect(readMedia).toHaveBeenCalledTimes(2);
  });

  it.each<[string, SignIn]>([
    ['a moderator acting as the owner', { impersonatedBy: 1 }],
    ['a scoped key', key(TokenScope.Full & ~TokenScope.UserRead)],
    [
      'an app token',
      { context: { subject: { type: 'oauth', id: 1 }, tokenScope: TokenScope.Full } },
    ],
    ['a query token', { query: { token: 'abc' } }],
  ])('refuses %s, reading nothing', async (_label, signIn) => {
    const res = await call(undefined, signIn);
    expect(res.statusCode).toBe(403);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(readMedia).not.toHaveBeenCalled();
  });

  it("holds an image above its model's held level to that model's owner, as image.get does", async () => {
    heldFor.mockResolvedValue({ level: 1, ownerId: 50 });
    const held = await call();
    expect(heldFor).toHaveBeenCalledWith(30);
    expect(held.statusCode).toBe(404);
    expect(getGetUrlByKey).not.toHaveBeenCalled();

    heldFor.mockResolvedValue({ level: 4, ownerId: 50 });
    expect((await call()).statusCode).toBe(200);
    heldFor.mockResolvedValue({ level: 1, ownerId: 7 });
    expect((await call()).statusCode).toBe(200);
  });

  it('refuses when the held level cannot be read', async () => {
    heldFor.mockRejectedValue(new Error('cache down'));
    const res = await call();
    expect(res.statusCode).toBe(503);
    expect(getGetUrlByKey).not.toHaveBeenCalled();
  });
});
