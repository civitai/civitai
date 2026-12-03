import { describe, expect, it, vi } from 'vitest';
import type * as MiddlewareTrpc from '~/server/middleware.trpc';
import { isFailClosedRateLimitScope } from '~/server/utils/rate-limit-bucket';
import { usageLimits } from '~/shared/constants/usage-limits';

/**
 * A merch claim grants Buzz. `rateLimit` skips itself under test, so what is pinned is that
 * `claimByKey` is built with its limit, and that the limit fails closed: delete the
 * `.use(rateLimit(...))` and this goes red.
 */
const { rateLimitCalls, built } = vi.hoisted(() => ({
  rateLimitCalls: [] as unknown[][],
  built: new Set<unknown>(),
}));

vi.mock('~/server/middleware.trpc', async (importOriginal) => {
  const original = await importOriginal<typeof MiddlewareTrpc>();
  return {
    ...original,
    rateLimit: (...args: Parameters<typeof original.rateLimit>) => {
      rateLimitCalls.push(args);
      const middleware = original.rateLimit(...args);
      built.add(middleware);
      for (const fn of (middleware as unknown as { _middlewares?: unknown[] })._middlewares ?? [])
        built.add(fn);
      return middleware;
    },
  };
});

const { merchRouter } = await import('~/server/routers/merch.router');

type ProcedureDef = { _def: { middlewares: unknown[] } };

describe('merch.claimByKey is rate-limited', () => {
  it('is built with merch.claim-attempts, in its own chain', () => {
    expect(rateLimitCalls).toEqual([[usageLimits('merch.claim-attempts')]]);
    const chain = (merchRouter as unknown as { _def: { procedures: Record<string, ProcedureDef> } })
      ._def.procedures.claimByKey._def.middlewares;
    expect(chain.filter((middleware) => built.has(middleware))).toHaveLength(1);
  });

  it('refuses rather than admits when the limit store is unreadable', () => {
    expect(isFailClosedRateLimitScope('merch.claimByKey')).toBe(true);
  });
});
