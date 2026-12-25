import { describe, expect, it, vi } from 'vitest';
import type * as MiddlewareTrpc from '~/server/middleware.trpc';
import { codeRulesOf } from '~/__tests__/usage-limit-rules';
import { isUsageLimitRef } from '~/shared/constants/usage-limits';
import { SONG_ADDS_RATE_LIMIT_KEY } from '~/server/schema/post.schema';

/**
 * Publishing a drafted continuation submits it, so `post.update` carries the submit procedure's
 * spam bound, on the same quota, for exactly the publishes that can submit one. `rateLimit` skips
 * itself under test (see placement.router.storyline-rate-limit.test.ts), so what is pinned is how
 * the procedure is built.
 */
const { rateLimitCalls, built } = vi.hoisted(() => ({
  rateLimitCalls: [] as unknown[][],
  built: new Map<unknown, unknown[]>(),
}));

vi.mock('~/server/middleware.trpc', async (importOriginal) => {
  const original = await importOriginal<typeof MiddlewareTrpc>();
  return {
    ...original,
    rateLimit: (...args: Parameters<typeof original.rateLimit>) => {
      rateLimitCalls.push(args);
      const middleware = original.rateLimit(...args);
      built.set(middleware, args);
      for (const fn of (middleware as unknown as { _middlewares?: unknown[] })._middlewares ?? [])
        built.set(fn, args);
      return middleware;
    },
  };
});

const { postRouter } = await import('~/server/routers/post.router');

type ProcedureDef = { _def: { middlewares: unknown[] } };
const limitersOf = (name: string) =>
  (postRouter as unknown as { _def: { procedures: Record<string, ProcedureDef> } })._def.procedures[
    name
  ]._def.middlewares
    .map((middleware) => built.get(middleware))
    .filter(Boolean) as Parameters<typeof MiddlewareTrpc.rateLimit>[];

/** A limiter counting on the bucket `placement.submitStorylineContinuation` counts on. */
const onStorylineBucket = ([rules]: Parameters<typeof MiddlewareTrpc.rateLimit>) =>
  isUsageLimitRef(rules) && rules.bucketKey === 'storyline:submitContinuation';

describe('post.update counts a continuation it submits against the submit quota', () => {
  it('carries the storyline submit limit, on the shared key', () => {
    const storyline = limitersOf('update').filter(onStorylineBucket);
    expect(storyline).toHaveLength(1);
    expect(codeRulesOf(storyline[0][0] as never)).toMatchObject([{ limit: 30, period: 3600 }]);
  });

  it('counts only a publish that names a price, which every submitting publish does', () => {
    const [[, condition]] = limitersOf('update').filter(onStorylineBucket);
    const ctx = {} as Parameters<NonNullable<typeof condition>>[1];
    expect(condition?.({ id: 1, publishedAt: new Date(), expectedPrice: 0 }, ctx)).toBe(true);
    expect(condition?.({ id: 1, publishedAt: new Date() }, ctx)).toBe(false);
    expect(condition?.({ id: 1, title: 'edit' }, ctx)).toBe(false);
  });
});

type Limiter = Parameters<typeof MiddlewareTrpc.rateLimit>;
const onSongBucket = ([, , options]: Limiter) => options?.sharedKey === SONG_ADDS_RATE_LIMIT_KEY;

// Every song add makes the server copy the song, so both routes count against one hourly limit
// (docs/features/music.md, Posting a song).
describe('song adds count against one limit, whichever procedure they come through', () => {
  it('limits every post.addSong call', () => {
    const limiters = limitersOf('addSong').filter(onSongBucket);
    expect(limiters).toHaveLength(1);
    expect(limiters[0][1]).toBeUndefined();
  });

  it('limits post.addImage only for a song, on the same rules', () => {
    const limiters = limitersOf('addImage').filter(onSongBucket);
    expect(limiters).toHaveLength(1);
    const [[rules, condition]] = limiters;
    expect(rules).toEqual(limitersOf('addSong').filter(onSongBucket)[0][0]);
    const ctx = {} as Parameters<NonNullable<typeof condition>>[1];
    expect(condition?.({ type: 'audio' }, ctx)).toBe(true);
    expect(condition?.({ type: 'image' }, ctx)).toBe(false);
    expect(condition?.({ type: 'video' }, ctx)).toBe(false);
  });

  // A middleware before .input() is handed no input, so its condition would throw on every add.
  it('reads the parsed input: the add-image limit comes after the input parser', () => {
    const middlewares = (
      postRouter as unknown as { _def: { procedures: Record<string, ProcedureDef> } }
    )._def.procedures.addImage._def.middlewares;
    const inputAt = middlewares.findIndex((fn) => (fn as { _type?: string })._type === 'input');
    const limitAt = middlewares.findIndex((fn) => {
      const limiter = built.get(fn) as Limiter | undefined;
      return !!limiter && onSongBucket(limiter);
    });
    expect(inputAt).toBeGreaterThan(-1);
    expect(limitAt).toBeGreaterThan(inputAt);
  });
});
