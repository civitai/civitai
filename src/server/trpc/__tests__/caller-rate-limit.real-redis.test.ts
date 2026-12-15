import { randomUUID } from 'crypto';
import { createClient } from 'redis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * The caller rate limit's counter script against a real Redis: every counter of a call is added
 * to, a new counter gets its TTL in the same script, and concurrent calls lose no count. CI's unit
 * job runs a Redis service and sets ROSTER_REDIS_URL; elsewhere this runs only when that is set.
 * Every key it writes is under a fresh user id, deleted afterwards.
 */

const url = process.env.ROSTER_REDIS_URL;
// CI must run these, not skip them: a lost variable or service would otherwise read as green.
if (process.env.CI && !url)
  throw new Error('ROSTER_REDIS_URL is not set: CI runs a Redis for this');

vi.mock('~/env/other', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isDev: false,
  isProd: true,
  isTest: false,
  isPreview: false,
}));

const { redisMock } = await import('~/__tests__/mocks/redis.mock');
const { countCallerCall, callerLimitCounters } = await import('~/server/trpc/caller-rate-limit');

// A user id no real data uses, distinct per run.
const userId = 900_000_000 + Math.floor(Math.random() * 1_000_000);
const subject = { kind: 'api_key' as const, userId, bucket: `key:${randomUUID().slice(0, 8)}` };

describe.skipIf(!url)('the caller rate limit counters on a real Redis', () => {
  const real = createClient({ url });
  const written = new Set<string>();

  beforeAll(async () => {
    await real.connect();
    redisMock.redis.eval.mockImplementation(((script: string, options: { keys: string[] }) => {
      options.keys.forEach((k) => written.add(k));
      return real.eval(script, options);
    }) as never);
  });
  afterAll(async () => {
    if (written.size) await real.del([...written]);
    await real.quit();
  });

  it('adds one to every counter of a call, and a new counter expires after its window', async () => {
    const nowMs = Date.now();
    await countCallerCall({ subject, path: 'image.get', mode: 'log', nowMs });
    const counters = callerLimitCounters(subject, 'image.get', nowMs);
    expect(counters).toHaveLength(6);
    for (const { key, windowSeconds } of counters) {
      expect(await real.get(key)).toBe('1');
      const ttl = await real.ttl(key);
      expect(ttl).toBeGreaterThan(windowSeconds);
      expect(ttl).toBeLessThanOrEqual(windowSeconds + 10);
    }
  });

  it('loses no count across concurrent calls, and reports the call over the limit', async () => {
    const nowMs = Date.now();
    const path = 'image.getDetail';
    const [imageMinute] = callerLimitCounters(subject, path, nowMs).filter(
      (c) => c.group === 'image_detail' && c.scope === 'caller' && c.windowSeconds === 60
    );
    const before = Number((await real.get(imageMinute.key)) ?? 0);
    // Up to the limit, concurrently.
    const verdicts = await Promise.all(
      Array.from({ length: 40 }, () => countCallerCall({ subject, path, mode: 'log', nowMs }))
    );
    expect(Number(await real.get(imageMinute.key))).toBe(before + 40);
    expect(verdicts.every((v) => !v.limited)).toBe(true);
    // Fill the rest of the window, then one more is over.
    await real.set(imageMinute.key, String(imageMinute.max), { KEEPTTL: true });
    const over = await countCallerCall({ subject, path, mode: 'enforce', nowMs });
    expect(over.limited).toBe(true);
  });

  it('a call over a caller limit reads the account counters without adding to them', async () => {
    const nowMs = Date.now();
    const path = 'image.get';
    const other = { ...subject, bucket: `key:${randomUUID().slice(0, 8)}` };
    const counters = callerLimitCounters(other, path, nowMs);
    const callerImage = counters.find(
      (c) => c.group === 'image_detail' && c.scope === 'caller' && c.windowSeconds === 60
    )!;
    const accountKeys = counters.filter((c) => c.scope === 'account').map((c) => c.key);
    const before = await Promise.all(
      accountKeys.map(async (k) => Number((await real.get(k)) ?? 0))
    );
    written.add(callerImage.key);
    await real.set(callerImage.key, String(callerImage.max), { EX: 70 });
    const verdict = await countCallerCall({ subject: other, path, mode: 'enforce', nowMs });
    expect(verdict.limited).toBe(true);
    expect(Number(await real.get(callerImage.key))).toBe(callerImage.max + 1);
    const after = await Promise.all(accountKeys.map(async (k) => Number((await real.get(k)) ?? 0)));
    expect(after).toEqual(before);
    // Under the limit, the same call adds to the account.
    await real.set(callerImage.key, '0', { EX: 70 });
    await countCallerCall({ subject: other, path, mode: 'enforce', nowMs });
    const added = await Promise.all(accountKeys.map(async (k) => Number((await real.get(k)) ?? 0)));
    expect(added).toEqual(before.map((n) => n + 1));
  });
});
