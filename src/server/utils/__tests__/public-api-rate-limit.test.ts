import type { NextApiRequest } from 'next';
import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Unit coverage for the public REST articles/collections rate limiter
 * (checkPublicApiRateLimit + resolveClientIp). The security-relevant contract:
 * the unauthenticated bucket is keyed on the Cloudflare-trusted
 * `CF-Connecting-IP` header (not the client-spoofable raw `X-Forwarded-For`
 * chain), so a caller can't rotate XFF to escape their per-IP window. The authed
 * bucket is keyed on the userId regardless of any header.
 *
 * The redis cache client is mocked so no real connection is constructed.
 */

import {
  checkFixedWindow,
  checkPublicApiRateLimit,
  resolveClientIp,
  PUBLIC_API_RATE_LIMIT_AUTH_MAX,
  PUBLIC_API_RATE_LIMIT_UNAUTH_MAX,
} from '../public-api-rate-limit';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { resetUsageLimitConfigCache } from '~/server/services/usage-limit-config.service';
const mockRedis = redisMock.redis;

function reqWith(headers: Record<string, string | string[]>): NextApiRequest {
  return { headers } as unknown as NextApiRequest;
}

// The key redis.incrBy was called with (the full bucket key).
function lastKey(): string {
  const calls = mockRedis.incrBy.mock.calls;
  return calls[calls.length - 1][0] as string;
}

describe('resolveClientIp', () => {
  it('prefers CF-Connecting-IP over X-Forwarded-For', () => {
    const ip = resolveClientIp(
      reqWith({ 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '1.2.3.4' })
    );
    expect(ip).toBe('203.0.113.7');
  });

  it('takes the first element when cf-connecting-ip is an array + trims whitespace', () => {
    const ip = resolveClientIp(reqWith({ 'cf-connecting-ip': [' 203.0.113.9 ', '5.5.5.5'] }));
    expect(ip).toBe('203.0.113.9');
  });

  it('falls back to X-Forwarded-For when there is no CF header (non-CF / local)', () => {
    const ip = resolveClientIp(reqWith({ 'x-forwarded-for': '198.51.100.1' }));
    expect(ip).toBe('198.51.100.1');
  });
});

describe('checkPublicApiRateLimit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetUsageLimitConfigCache();
    dbMock.dbRead.keyValue.findUnique.mockResolvedValue(null);
    mockRedis.incrBy.mockResolvedValue(1);
    mockRedis.expire.mockResolvedValue(true);
    mockRedis.ttl.mockResolvedValue(60);
  });

  it('unauth: keys the bucket on CF-Connecting-IP, not the raw XFF', async () => {
    await checkPublicApiRateLimit({
      req: reqWith({ 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '1.2.3.4' }),
      family: 'articles',
    });
    const key = lastKey();
    expect(key).toContain('ip:203.0.113.7');
    expect(key).not.toContain('1.2.3.4');
  });

  it('SECURITY: two requests with different injected XFF but the SAME CF-Connecting-IP share one bucket', async () => {
    await checkPublicApiRateLimit({
      req: reqWith({ 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '10.0.0.1' }),
      family: 'articles',
    });
    const keyA = lastKey();
    await checkPublicApiRateLimit({
      req: reqWith({ 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '10.0.0.99' }),
      family: 'articles',
    });
    const keyB = lastKey();
    expect(keyA).toBe(keyB);
  });

  it('each family gets its own bucket for the same client IP', async () => {
    const headers = { 'cf-connecting-ip': '203.0.113.7' };
    await checkPublicApiRateLimit({ req: reqWith(headers), family: 'articles' });
    const articlesKey = lastKey();
    await checkPublicApiRateLimit({ req: reqWith(headers), family: 'collections' });
    const collectionsKey = lastKey();
    expect(articlesKey).not.toBe(collectionsKey);
    expect(articlesKey).toContain('articles');
    expect(collectionsKey).toContain('collections');
  });

  it('authed: keys on the userId and ignores the client IP header entirely', async () => {
    await checkPublicApiRateLimit({
      req: reqWith({ 'cf-connecting-ip': '203.0.113.7' }),
      family: 'articles',
      userId: 42,
    });
    const key = lastKey();
    expect(key).toContain('user:42');
    expect(key).not.toContain('203.0.113.7');
  });

  it('over the ceiling → not allowed + Retry-After = live TTL', async () => {
    mockRedis.incrBy.mockResolvedValue(PUBLIC_API_RATE_LIMIT_UNAUTH_MAX + 1);
    mockRedis.ttl.mockResolvedValue(9);
    const res = await checkPublicApiRateLimit({
      req: reqWith({ 'cf-connecting-ip': '203.0.113.7' }),
      family: 'articles',
    });
    expect(res).toMatchObject({ allowed: false, retryAfterSeconds: 9 });
    // A signed-out caller is keyed by IP: the meta says when, and names no limit or counts.
    if (res.allowed) throw new Error('expected a refusal');
    expect(res.rateLimit).toEqual({ retryAfterSeconds: 9, retryAt: expect.any(String) });
  });

  it.each(['articles', 'collections', 'posts', 'comics'] as const)(
    "reads a signed-in caller's %s limit from the usage-limits row, and names it on the refusal",
    async (family) => {
      const req = reqWith({ 'cf-connecting-ip': '203.0.113.7' });
      mockRedis.incrBy.mockResolvedValue(6);
      mockRedis.ttl.mockResolvedValue(9);
      // The code default (120) admits a 6th request a minute.
      expect(await checkPublicApiRateLimit({ req, family, userId: 42 })).toEqual({
        allowed: true,
      });

      resetUsageLimitConfigCache();
      dbMock.dbRead.keyValue.findUnique.mockResolvedValue({
        value: { version: 1, limits: { 'api.v1.reads': { base: 5 } } },
      } as never);
      const res = await checkPublicApiRateLimit({ req, family, userId: 42 });
      expect(res).toMatchObject({
        allowed: false,
        retryAfterSeconds: 9,
        rateLimit: { id: 'api.v1.reads', kind: 'abuse', retryAfterSeconds: 9 },
      });
    }
  );

  it("reads a signed-in verify's limit from the usage-limits row", async () => {
    dbMock.dbRead.keyValue.findUnique.mockResolvedValue({
      value: { version: 1, limits: { 'api.v1.verify': { base: 3 } } },
    } as never);
    mockRedis.incrBy.mockResolvedValue(4);
    mockRedis.ttl.mockResolvedValue(9);
    const req = reqWith({ 'cf-connecting-ip': '203.0.113.7' });
    expect(await checkPublicApiRateLimit({ req, family: 'verify', userId: 42 })).toMatchObject({
      allowed: false,
      rateLimit: { id: 'api.v1.verify' },
    });
  });

  it('verify refuses an anonymous caller at its 11th request a minute, where articles still allows', async () => {
    mockRedis.incrBy.mockResolvedValue(11);
    mockRedis.ttl.mockResolvedValue(9);
    const req = reqWith({ 'cf-connecting-ip': '203.0.113.7' });
    expect(await checkPublicApiRateLimit({ req, family: 'verify' })).toMatchObject({
      allowed: false,
      retryAfterSeconds: 9,
    });
    expect(await checkPublicApiRateLimit({ req, family: 'articles' })).toEqual({ allowed: true });
  });

  it.each([
    [120, true],
    [121, false],
  ])(
    'creator reactions request %i uses the authenticated Images API ceiling',
    async (count, allowed) => {
      mockRedis.incrBy.mockResolvedValue(count);
      const res = await checkPublicApiRateLimit({
        req: reqWith({}),
        family: 'creator-image-reactions',
        userId: 42,
      });
      expect(res.allowed).toBe(allowed);
      expect(lastKey()).toContain('creator-image-reactions:user:42');
    }
  );

  // `/api/v1/images?withMeta=true` while generationDataRequiresLogin is on: 30 a minute signed
  // out, 120 a minute signed in or keyed.
  it.each([
    ['refuses an anonymous caller at its 31st request a minute', 31, undefined, false],
    ['allows an anonymous caller its 30th request a minute', 30, undefined, true],
    ['allows a signed-in caller its 120th request a minute', 120, 42, true],
    ['refuses a signed-in caller at its 121st request a minute', 121, 42, false],
  ])('images-meta %s', async (_l, count, userId, allowed) => {
    mockRedis.incrBy.mockResolvedValue(count);
    mockRedis.ttl.mockResolvedValue(9);
    const req = reqWith({ 'cf-connecting-ip': '203.0.113.7' });
    const res = await checkPublicApiRateLimit({ req, family: 'images-meta', userId });
    // Its numbers stay in code (a Go port mirrors them), so its refusal names no registry id.
    expect(res).toEqual(
      allowed
        ? { allowed: true }
        : {
            allowed: false,
            retryAfterSeconds: 9,
            rateLimit: { retryAfterSeconds: 9, retryAt: expect.any(String) },
          }
    );
    expect(lastKey()).toContain(userId ? 'images-meta:user:42' : 'images-meta:ip:203.0.113.7');
  });

  it('a signed-in refusal by a failed store names no limit of the caller', async () => {
    mockRedis.incrBy.mockRejectedValue(new Error('redis down'));
    const req = reqWith({ 'cf-connecting-ip': '203.0.113.7' });
    const res = await checkPublicApiRateLimit({
      req,
      family: 'verify',
      userId: 42,
      failOpen: false,
    });
    if (res.allowed) throw new Error('expected a refusal');
    expect(res.rateLimit).not.toHaveProperty('id');
  });

  it('a caller that asks to fail closed is refused when redis errors', async () => {
    mockRedis.incrBy.mockRejectedValue(new Error('redis down'));
    const req = reqWith({ 'cf-connecting-ip': '203.0.113.7' });
    expect(await checkPublicApiRateLimit({ req, family: 'verify', failOpen: false })).toMatchObject(
      {
        allowed: false,
      }
    );
  });

  it('authed callers get the higher ceiling (still allowed at the unauth max + 1)', async () => {
    mockRedis.incrBy.mockResolvedValue(PUBLIC_API_RATE_LIMIT_UNAUTH_MAX + 1);
    const res = await checkPublicApiRateLimit({
      req: reqWith({ 'cf-connecting-ip': '203.0.113.7' }),
      family: 'articles',
      userId: 42,
    });
    expect(PUBLIC_API_RATE_LIMIT_AUTH_MAX).toBeGreaterThan(PUBLIC_API_RATE_LIMIT_UNAUTH_MAX);
    expect(res).toEqual({ allowed: true });
  });

  it('redis error → FAIL OPEN (allowed)', async () => {
    mockRedis.incrBy.mockRejectedValue(new Error('redis down'));
    const res = await checkPublicApiRateLimit({
      req: reqWith({ 'cf-connecting-ip': '203.0.113.7' }),
      family: 'articles',
    });
    expect(res).toEqual({ allowed: true });
  });
});

describe('checkFixedWindow', () => {
  it('refuses on a redis error when the caller asks to fail closed', async () => {
    mockRedis.incrBy.mockRejectedValue(new Error('redis down'));
    expect(await checkFixedWindow('k', 10, 60, { failOpen: false })).toEqual({
      allowed: false,
      retryAfterSeconds: 60,
    });
    expect(await checkFixedWindow('k', 10, 60)).toEqual({ allowed: true });
  });
});
