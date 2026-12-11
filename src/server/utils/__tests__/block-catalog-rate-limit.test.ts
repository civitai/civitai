import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Unit coverage for the App Blocks catalog per-token rate limiter
 * (checkBlockCatalogRateLimit). Three contracts matter:
 *   (a) under the ceiling → allowed;
 *   (b) over the ceiling → not allowed + a sane Retry-After (the live TTL);
 *   (c) any redis error → FAIL OPEN (allowed) — the catalog must never break
 *       because the limiter's redis is down.
 *
 * The redis cache client is mocked so no real connection is constructed.
 */

import {
  checkBlockCatalogRateLimit,
  checkBlockEstimateCellsRateLimit,
  checkBlockSubmitRateLimit,
  checkBlockSubmitUserRateLimit,
  BLOCK_CATALOG_RATE_LIMIT_MAX,
  BLOCK_CATALOG_RATE_LIMIT_WINDOW_SECONDS,
} from '../block-catalog-rate-limit';
import { redisMock } from '~/__tests__/mocks/redis.mock';
const mockRedis = redisMock.redis;

const KEY = `blocks:token-rate-limit:catalog:bki_test`;

describe('checkBlockCatalogRateLimit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRedis.expire.mockResolvedValue(true);
    mockRedis.ttl.mockResolvedValue(BLOCK_CATALOG_RATE_LIMIT_WINDOW_SECONDS);
  });

  it('first hit of a window → allowed and sets the TTL', async () => {
    mockRedis.incrBy.mockResolvedValue(1);
    const res = await checkBlockCatalogRateLimit('bki_test');
    expect(res).toEqual({ allowed: true });
    expect(mockRedis.incrBy).toHaveBeenCalledWith(KEY, 1);
    expect(mockRedis.expire).toHaveBeenCalledWith(KEY, BLOCK_CATALOG_RATE_LIMIT_WINDOW_SECONDS);
  });

  it('at the ceiling → still allowed (boundary is inclusive)', async () => {
    mockRedis.incrBy.mockResolvedValue(BLOCK_CATALOG_RATE_LIMIT_MAX);
    const res = await checkBlockCatalogRateLimit('bki_test');
    expect(res).toEqual({ allowed: true });
  });

  it('subsequent hit (count>1) does NOT reset the TTL on a live window', async () => {
    mockRedis.incrBy.mockResolvedValue(5);
    mockRedis.ttl.mockResolvedValue(7); // live window
    const res = await checkBlockCatalogRateLimit('bki_test');
    expect(res).toEqual({ allowed: true });
    expect(mockRedis.expire).not.toHaveBeenCalled();
  });

  it('re-asserts a lost TTL (ttl<0) on a non-first hit', async () => {
    mockRedis.incrBy.mockResolvedValue(5);
    mockRedis.ttl.mockResolvedValue(-1); // TTL was lost
    await checkBlockCatalogRateLimit('bki_test');
    expect(mockRedis.expire).toHaveBeenCalledWith(KEY, BLOCK_CATALOG_RATE_LIMIT_WINDOW_SECONDS);
  });

  it('over the ceiling → not allowed + Retry-After = live TTL', async () => {
    mockRedis.incrBy.mockResolvedValue(BLOCK_CATALOG_RATE_LIMIT_MAX + 1);
    mockRedis.ttl.mockResolvedValue(4); // remaining window
    const res = await checkBlockCatalogRateLimit('bki_test');
    expect(res).toEqual({ allowed: false, retryAfterSeconds: 4 });
  });

  it('over the ceiling with an unset/invalid TTL → falls back to the full window', async () => {
    mockRedis.incrBy.mockResolvedValue(BLOCK_CATALOG_RATE_LIMIT_MAX + 10);
    mockRedis.ttl.mockResolvedValue(-2); // key reported as gone
    const res = await checkBlockCatalogRateLimit('bki_test');
    expect(res).toEqual({
      allowed: false,
      retryAfterSeconds: BLOCK_CATALOG_RATE_LIMIT_WINDOW_SECONDS,
    });
  });

  it('redis error (incr throws) → FAIL OPEN (allowed)', async () => {
    mockRedis.incrBy.mockRejectedValue(new Error('redis down'));
    const res = await checkBlockCatalogRateLimit('bki_test');
    expect(res).toEqual({ allowed: true });
  });

  it('redis error on the over-limit TTL read → FAIL OPEN (allowed)', async () => {
    // incr says over-limit, but the follow-up ttl read throws → the catch fails
    // open rather than 429ing on a half-broken redis.
    mockRedis.incrBy.mockResolvedValue(BLOCK_CATALOG_RATE_LIMIT_MAX + 1);
    mockRedis.ttl.mockRejectedValue(new Error('redis down'));
    const res = await checkBlockCatalogRateLimit('bki_test');
    expect(res).toEqual({ allowed: true });
  });
});

/**
 * The ESTIMATE-CELLS bucket: what `blocks.estimateWorkflowBatch` charges per CELL,
 * on top of the one catalog token it charges per call.
 *
 * The ceiling and window are pinned as LITERALS (150 cells / 10 s) rather than read
 * from the module's constants: an assertion built from the constant it checks
 * moves with it and can never notice the number changing.
 */
describe('checkBlockEstimateCellsRateLimit', () => {
  // The install alone — NOT the viewer — exactly like the catalog key above. A
  // per-viewer key would let the install-wide total grow with the viewer count.
  const CELLS_KEY = 'blocks:token-rate-limit:estimate-cells:page_apb_grid';

  beforeEach(() => {
    vi.clearAllMocks();
    mockRedis.expire.mockResolvedValue(true);
    mockRedis.ttl.mockResolvedValue(10);
  });

  it('charges the bucket the CELL COUNT, on a key holding the install', async () => {
    mockRedis.incrBy.mockResolvedValue(11);
    const res = await checkBlockEstimateCellsRateLimit('page_apb_grid', 11);
    expect(res).toEqual({ allowed: true });
    expect(mockRedis.incrBy).toHaveBeenCalledTimes(1);
    expect(mockRedis.incrBy).toHaveBeenCalledWith(CELLS_KEY, 11);
  });

  it('arms a 10 s window on the first charge of a window', async () => {
    // First charge of a fresh window: the counter comes back equal to the weight.
    mockRedis.incrBy.mockResolvedValue(11);
    await checkBlockEstimateCellsRateLimit('page_apb_grid', 11);
    expect(mockRedis.expire).toHaveBeenCalledWith(CELLS_KEY, 10);
  });

  it('allows the 150th cell of a window and refuses the 151st', async () => {
    mockRedis.incrBy.mockResolvedValue(150);
    expect(await checkBlockEstimateCellsRateLimit('page_apb_grid', 16)).toEqual({
      allowed: true,
    });
    mockRedis.incrBy.mockResolvedValue(151);
    mockRedis.ttl.mockResolvedValue(7);
    expect(await checkBlockEstimateCellsRateLimit('page_apb_grid', 1)).toEqual({
      allowed: false,
      retryAfterSeconds: 7,
    });
  });

  it('does not share a window with the catalog bucket the same call charges', async () => {
    mockRedis.incrBy.mockResolvedValue(3);
    await checkBlockEstimateCellsRateLimit('page_apb_grid', 3);
    await checkBlockCatalogRateLimit('page_apb_grid');
    expect(mockRedis.incrBy.mock.calls).toEqual([
      ['blocks:token-rate-limit:estimate-cells:page_apb_grid', 3],
      ['blocks:token-rate-limit:catalog:page_apb_grid', 1],
    ]);
  });

  it('redis throws → FAIL OPEN, like every sibling bucket', async () => {
    mockRedis.incrBy.mockRejectedValue(new Error('redis down'));
    expect(await checkBlockEstimateCellsRateLimit('page_apb_grid', 16)).toEqual({
      allowed: true,
    });
  });
});

describe('checkBlockSubmitRateLimit', () => {
  const SUBMIT_KEY = 'blocks:token-rate-limit:submit:bki_test:user:42';

  beforeEach(() => {
    vi.clearAllMocks();
    mockRedis.expire.mockResolvedValue(true);
    mockRedis.ttl.mockResolvedValue(10);
  });

  it('charges one call on a key holding the install AND the token subject', async () => {
    mockRedis.incrBy.mockResolvedValue(1);
    expect(await checkBlockSubmitRateLimit('bki_test', 'user:42')).toEqual({ allowed: true });
    expect(mockRedis.incrBy).toHaveBeenCalledWith(SUBMIT_KEY, 1);
    expect(mockRedis.expire).toHaveBeenCalledWith(SUBMIT_KEY, 10);
  });

  it('allows twice the catalog ceiling a window and refuses one more', async () => {
    mockRedis.incrBy.mockResolvedValue(2 * BLOCK_CATALOG_RATE_LIMIT_MAX);
    expect(await checkBlockSubmitRateLimit('bki_test', 'user:42')).toEqual({ allowed: true });
    mockRedis.incrBy.mockResolvedValue(2 * BLOCK_CATALOG_RATE_LIMIT_MAX + 1);
    mockRedis.ttl.mockResolvedValue(4);
    expect(await checkBlockSubmitRateLimit('bki_test', 'user:42')).toEqual({
      allowed: false,
      retryAfterSeconds: 4,
    });
  });

  it('two viewers of one install never share a window', async () => {
    mockRedis.incrBy.mockResolvedValue(1);
    await checkBlockSubmitRateLimit('bki_test', 'user:42');
    await checkBlockSubmitRateLimit('bki_test', 'user:43');
    expect(mockRedis.incrBy.mock.calls.map(([k]) => k)).toEqual([
      SUBMIT_KEY,
      'blocks:token-rate-limit:submit:bki_test:user:43',
    ]);
  });

  it('redis throws → FAIL OPEN, like every sibling bucket', async () => {
    mockRedis.incrBy.mockRejectedValue(new Error('redis down'));
    expect(await checkBlockSubmitRateLimit('bki_test', 'user:42')).toEqual({ allowed: true });
  });
});

describe('checkBlockSubmitUserRateLimit', () => {
  const USER_KEY = 'blocks:token-rate-limit:submit-user:user:42';

  beforeEach(() => {
    vi.clearAllMocks();
    mockRedis.expire.mockResolvedValue(true);
    mockRedis.ttl.mockResolvedValue(10);
  });

  it('charges one call on a key holding the subject alone, never the install', async () => {
    mockRedis.incrBy.mockResolvedValue(1);
    expect(await checkBlockSubmitUserRateLimit('user:42')).toEqual({ allowed: true });
    expect(mockRedis.incrBy).toHaveBeenCalledWith(USER_KEY, 1);
    expect(mockRedis.expire).toHaveBeenCalledWith(USER_KEY, 10);
  });

  it('allows twice the per-install submit ceiling a window and refuses one more', async () => {
    mockRedis.incrBy.mockResolvedValue(4 * BLOCK_CATALOG_RATE_LIMIT_MAX);
    expect(await checkBlockSubmitUserRateLimit('user:42')).toEqual({ allowed: true });
    mockRedis.incrBy.mockResolvedValue(4 * BLOCK_CATALOG_RATE_LIMIT_MAX + 1);
    mockRedis.ttl.mockResolvedValue(6);
    expect(await checkBlockSubmitUserRateLimit('user:42')).toEqual({
      allowed: false,
      retryAfterSeconds: 6,
    });
  });

  it('redis throws → FAIL OPEN, like every sibling bucket', async () => {
    mockRedis.incrBy.mockRejectedValue(new Error('redis down'));
    expect(await checkBlockSubmitUserRateLimit('user:42')).toEqual({ allowed: true });
  });
});

describe('claimBlockStandingConsentSlot — fails CLOSED', () => {
  const counts = new Map<string, number>();
  function inMemoryMulti() {
    const ops: Array<() => unknown> = [];
    const chain = {
      set: (k: string, v: string, o?: { NX?: boolean }) => {
        ops.push(() => {
          if (o?.NX && counts.has(k)) return null;
          counts.set(k, Number(v));
          return 'OK';
        });
        return chain;
      },
      incrBy: (k: string, by: number) => {
        ops.push(() => {
          const n = (counts.get(k) ?? 0) + by;
          counts.set(k, n);
          return n;
        });
        return chain;
      },
      exec: async () => ops.map((op) => op()),
    };
    return chain;
  }

  beforeEach(() => {
    counts.clear();
    mockRedis.multi.mockReset();
    mockRedis.multi.mockImplementation(inMemoryMulti as never);
  });

  it('allows five per viewer and app in a window, refuses the sixth', async () => {
    const { claimBlockStandingConsentSlot, BLOCK_STANDING_CONSENT_RATE_LIMIT_MAX } = await import(
      '../block-catalog-rate-limit'
    );
    const results = [];
    for (let i = 0; i < BLOCK_STANDING_CONSENT_RATE_LIMIT_MAX + 1; i++) {
      results.push(await claimBlockStandingConsentSlot(42, 'apb_x'));
    }
    expect(results).toEqual([true, true, true, true, true, false]);
    expect(await claimBlockStandingConsentSlot(42, 'apb_other')).toBe(true);
    expect(await claimBlockStandingConsentSlot(43, 'apb_x')).toBe(true);
  });

  it('the submit bucket is its own: a full consent bucket leaves it untouched, and it caps at five too', async () => {
    const { claimBlockStandingConsentSlot, claimBlockStandingSubmitSlot } = await import(
      '../block-catalog-rate-limit'
    );
    for (let i = 0; i < 6; i++) await claimBlockStandingConsentSlot(42, 'apb_x');
    const results = [];
    for (let i = 0; i < 6; i++) results.push(await claimBlockStandingSubmitSlot(42, 'apb_x'));
    expect(results).toEqual([true, true, true, true, true, false]);
    expect([...counts.keys()].sort()).toEqual([
      'blocks:token-rate-limit:standing-consent:42:apb_x',
      'blocks:token-rate-limit:standing-submit:42:apb_x',
    ]);
  });

  it('the publish bucket is its own and caps at five per viewer per app', async () => {
    const { claimBlockStandingConsentSlot, claimBlockStandingPublishSlot } = await import(
      '../block-catalog-rate-limit'
    );
    for (let i = 0; i < 6; i++) await claimBlockStandingConsentSlot(42, 'apb_x');
    const results = [];
    for (let i = 0; i < 6; i++) results.push(await claimBlockStandingPublishSlot(42, 'apb_x'));
    expect(results).toEqual([true, true, true, true, true, false]);
    expect(await claimBlockStandingPublishSlot(42, 'apb_other')).toBe(true);
    expect(await claimBlockStandingPublishSlot(43, 'apb_x')).toBe(true);
    expect([...counts.keys()]).toContain('blocks:token-rate-limit:standing-publish:42:apb_x');
  });

  it('the image bucket caps the images a viewer lets an app publish per window, not the calls', async () => {
    const { claimBlockStandingPublishImages, BLOCK_STANDING_PUBLISH_IMAGE_LIMIT_MAX } =
      await import('../block-catalog-rate-limit');
    expect(BLOCK_STANDING_PUBLISH_IMAGE_LIMIT_MAX).toBe(20);
    // 🔴 RED CONTROL for the image cap: five calls of twenty outputs, the second is refused.
    const results = [];
    for (let i = 0; i < 5; i++)
      results.push(await claimBlockStandingPublishImages(42, 'apb_x', 20));
    expect(results).toEqual([true, false, false, false, false]);
    expect(await claimBlockStandingPublishImages(42, 'apb_other', 20)).toBe(true);
    expect(await claimBlockStandingPublishImages(43, 'apb_x', 20)).toBe(true);
    expect([...counts.keys()]).toContain(
      'blocks:token-rate-limit:standing-publish-images:42:apb_x'
    );
  });

  it('the image bucket adds up small calls and refuses the one that crosses the cap', async () => {
    const { claimBlockStandingPublishImages } = await import('../block-catalog-rate-limit');
    const results = [];
    for (const n of [8, 8, 4, 1])
      results.push(await claimBlockStandingPublishImages(42, 'apb_x', n));
    expect(results).toEqual([true, true, true, false]);
  });

  it('the image bucket refuses when the store throws', async () => {
    const { claimBlockStandingPublishImages } = await import('../block-catalog-rate-limit');
    mockRedis.multi.mockImplementation((() => {
      throw new Error('redis down');
    }) as never);
    expect(await claimBlockStandingPublishImages(42, 'apb_x', 1)).toBe(false);
  });

  it('arms the window in the same MULTI that creates the key, so the count resets', async () => {
    const { claimBlockStandingConsentSlot, BLOCK_STANDING_CONSENT_RATE_LIMIT_WINDOW_SECONDS } =
      await import('../block-catalog-rate-limit');
    const set = vi.fn();
    mockRedis.multi.mockImplementation((() => {
      const chain = {
        set: (...a: unknown[]) => (set(...a), chain),
        incrBy: () => chain,
        exec: async () => ['OK', 1],
      };
      return chain;
    }) as never);
    await claimBlockStandingConsentSlot(42, 'apb_x');
    expect(set).toHaveBeenCalledWith(expect.stringContaining(':42:apb_x'), '0', {
      NX: true,
      EX: BLOCK_STANDING_CONSENT_RATE_LIMIT_WINDOW_SECONDS,
    });
  });

  it('refuses when the store throws', async () => {
    const { claimBlockStandingConsentSlot } = await import('../block-catalog-rate-limit');
    mockRedis.multi.mockImplementation((() => {
      throw new Error('redis down');
    }) as never);
    expect(await claimBlockStandingConsentSlot(42, 'apb_x')).toBe(false);
  });

  it('refuses on a reply that is not a count', async () => {
    const { claimBlockStandingConsentSlot } = await import('../block-catalog-rate-limit');
    mockRedis.multi.mockImplementation((() => ({
      set() {
        return this;
      },
      incrBy() {
        return this;
      },
      exec: async () => null,
    })) as never);
    expect(await claimBlockStandingConsentSlot(42, 'apb_x')).toBe(false);
  });
});
