import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';
import type * as CachedFlagGate from '~/server/utils/cached-flag-gate';

// `image-metrics-ssr-guard` on the image page's metric read, through getImageMetricsObject with
// the REAL MetricService over a fake ClickHouse client: only process boundaries are mocked.
// image-metrics-swr is ON throughout, as in production.

vi.hoisted(() => {
  // The event-engine logger is on at DEBUG under NODE_ENV=test and reads its level once, at import.
  process.env.EVENT_ENGINE_LOG_LEVEL = 'ERROR';
});

const { ch, isFliptSyncMock } = vi.hoisted(() => {
  const state = {
    behaviour: 'answer' as 'answer' | 'hang' | 'fail',
    delayMs: 0,
    signals: [] as (AbortSignal | undefined)[],
  };
  // Answers `Like: 11` for every id a populate names, after `delayMs`; `hang` never answers
  // unless the query is aborted. An abort rejects the query, as the real client does.
  const query = vi.fn(
    async ({ query, abort_signal }: { query: string; abort_signal?: AbortSignal }) => {
      state.signals.push(abort_signal);
      const ids = (/entityId IN \(([^)]*)\)/.exec(query)?.[1] ?? '').split(',').map(Number);
      if (state.behaviour === 'fail') throw new Error('Code: 241. DB::Exception: memory limit');
      await new Promise<void>((resolve, reject) => {
        const timer = state.behaviour === 'hang' ? undefined : setTimeout(resolve, state.delayMs);
        abort_signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(new Error('The user aborted a request.'));
          },
          { once: true }
        );
      });
      return {
        json: async () => ids.map((id) => ({ entityId: id, metricType: 'Like', value: 11 })),
      };
    }
  );
  return { ch: { client: { query }, query, state }, isFliptSyncMock: vi.fn() };
});

vi.mock('~/server/clickhouse/client', () => ({ clickhouse: ch.client }));
vi.mock('~/server/clickhouse/metrics-client', () => ({ clickhouseMetrics: undefined }));
// The flag gates re-read Flipt on every call instead of once per 5s, so a case may turn a flag off.
vi.mock('~/server/utils/cached-flag-gate', async (importOriginal) => ({
  ...(await importOriginal<typeof CachedFlagGate>()),
  createCachedFlagGate: (read: () => boolean | null) => () => read() === true,
}));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFliptSync: isFliptSyncMock,
  getFliptClientSync: () => ({}),
}));

import { getImageMetricsObject } from '../image.service';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { resetEnv, setEnv } from '~/__tests__/mocks/env.mock';

const FLAGS: Record<string, boolean> = {
  'image-metrics-ssr-guard': true,
  'image-metrics-swr': true,
};
// The schema defaults: 150ms for the server render, 3000ms otherwise, 4 server-render reads.
const SSR_MAX_CONCURRENT = 4;

const ssrAnonymous = { guard: { mode: 'ssr' as const, anonymous: true } };
const ssrSignedIn = { guard: { mode: 'ssr' as const, anonymous: false } };
const fill = { guard: { mode: 'fill' as const, anonymous: true } };

const read = (id: number, options: Parameters<typeof getImageMetricsObject>[1]) =>
  getImageMetricsObject([{ id }], options);

const timed = async <T>(work: Promise<T>) => {
  const start = performance.now();
  const value = await work;
  return { value, ms: performance.now() - start };
};

const staleHashes = new Map<string, Record<string, string>>();
// Past the refresh age (1h), inside the max-staleness bound: served, and due for a refresh.
const stale = (id: number) =>
  staleHashes.set(`metrics:Image:${id}`, {
    Like: '3',
    _populatedAt: String(Math.floor(Date.now() / 1000) - 7_200),
  });

describe('image-metrics-ssr-guard on the image page metric read', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Breakers and bulkheads are per process: each case starts with fresh ones.
    globalThis.__civitaiImageMetricsGuard = undefined;
    Object.assign(ch.state, { behaviour: 'answer', delayMs: 0, signals: [] });
    staleHashes.clear();
    isFliptSyncMock.mockImplementation((key: string) => FLAGS[key] ?? null);
    // Every id not marked stale is a cold miss whose populate lock is won.
    redisMock.redis.hGetAll.mockImplementation(async (key: string) => staleHashes.get(key) ?? {});
    redisMock.redis.get.mockResolvedValue(null);
    redisMock.redis.eval.mockResolvedValue(1);
  });

  afterEach(() => {
    vi.useRealTimers();
    resetEnv();
  });

  it('a server render returns within its budget with stats unknown when ClickHouse hangs, and cancels the query', async () => {
    ch.state.behaviour = 'hang';

    const { value, ms } = await timed(read(1, ssrAnonymous));

    expect(value[1]).toBeUndefined();
    expect(ms).toBeLessThan(1_000);
    expect(ch.query).toHaveBeenCalledTimes(1);
    expect(ch.state.signals[0]?.aborted).toBe(true);
  });

  it('only the server render gets the short budget: a client read waits for a slow answer', async () => {
    ch.state.delayMs = 400;

    const clientRead = await timed(read(2, fill));
    const ssrRead = await timed(read(3, ssrAnonymous));

    expect(clientRead.value[2]?.reactionLike).toBe(11);
    expect(ssrRead.value[3]).toBeUndefined();
    expect(ssrRead.ms).toBeLessThan(400);
  });

  it('a client read past its budget answers unknown but lets the lookup finish, so it still fills the cache', async () => {
    // Operator decision on #11475 round 0: only the server render's read is cancelled.
    setEnv({ CLICKHOUSE_IMAGE_METRICS_TIMEOUT_MS: 100 });
    ch.state.delayMs = 300;

    expect((await read(4, fill))[4]).toBeUndefined();
    await expect(ch.query.mock.results[0].value).resolves.toBeDefined();
    expect(ch.state.signals[0]?.aborted).not.toBe(true);
  });

  it('a server render past the per-process cap answers unknown at once, without querying', async () => {
    // A budget long enough that the capped reads still hold their slots however slow the run.
    setEnv({ CLICKHOUSE_IMAGE_METRICS_SSR_TIMEOUT_MS: 2_000 });
    ch.state.behaviour = 'hang';
    const inFlight = Array.from({ length: SSR_MAX_CONCURRENT }, (_, i) =>
      read(10 + i, ssrAnonymous)
    );
    await vi.waitFor(() => expect(ch.query).toHaveBeenCalledTimes(SSR_MAX_CONCURRENT));

    const { value, ms } = await timed(read(20, ssrAnonymous));

    expect(value[20]).toBeUndefined();
    expect(ms).toBeLessThan(1_000);
    expect(ch.query).toHaveBeenCalledTimes(SSR_MAX_CONCURRENT);
    await Promise.all(inFlight);
  });

  it('the breaker opens once most of 20 reads fail, then closes again through a single probe', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = 1_900_000_000_000;
    vi.setSystemTime(start);
    ch.state.behaviour = 'fail';
    for (let i = 0; i < 20; i++)
      expect((await read(100 + i, ssrAnonymous))[100 + i]).toBeUndefined();
    expect(ch.query).toHaveBeenCalledTimes(20);

    // Open: nothing reaches ClickHouse, and a stale id is served without queueing its refresh.
    stale(130);
    expect((await read(120, ssrSignedIn))[120]).toBeUndefined();
    expect((await read(130, ssrSignedIn))[130]?.reactionLike).toBe(3);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(ch.query).toHaveBeenCalledTimes(20);

    // Half-open after 30s: one probe goes through, and a read beside it is turned away.
    vi.setSystemTime(start + 30_001);
    ch.state.behaviour = 'answer';
    ch.state.delayMs = 50;
    const probe = read(200, ssrAnonymous);
    await vi.waitFor(() => expect(ch.query).toHaveBeenCalledTimes(21));
    expect((await read(201, ssrAnonymous))[201]).toBeUndefined();
    expect((await probe)[200]?.reactionLike).toBe(11);
    expect(ch.query).toHaveBeenCalledTimes(21);

    // The probe succeeded: closed again.
    expect((await read(202, ssrAnonymous))[202]?.reactionLike).toBe(11);
    expect(ch.query).toHaveBeenCalledTimes(22);
  });

  it('an anonymous server render does not feed the background refresher; a signed-in one does', async () => {
    stale(300);
    stale(301);

    expect((await read(300, ssrAnonymous))[300]?.reactionLike).toBe(3);
    // The refresher batches for 1s before it runs.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(ch.query).not.toHaveBeenCalled();

    expect((await read(301, ssrSignedIn))[301]?.reactionLike).toBe(3);
    await vi.waitFor(() => expect(ch.query).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    expect(ch.query.mock.calls[0][0].query).toContain('301');
  });
});

describe('image-metrics-anon-guard on the image page client read', () => {
  const anonPageRead = { guard: { mode: 'fill' as const, anonymous: true, pageClientRead: true } };
  const signedInPageRead = {
    guard: { mode: 'fill' as const, anonymous: false, pageClientRead: true },
  };
  // `image.getStats`: the browser's fill-in, which must keep reading ClickHouse.
  const anonFillIn = fill;

  beforeEach(() => {
    vi.clearAllMocks();
    globalThis.__civitaiImageMetricsGuard = undefined;
    Object.assign(ch.state, { behaviour: 'answer', delayMs: 0, signals: [] });
    staleHashes.clear();
    FLAGS['image-metrics-anon-guard'] = true;
    isFliptSyncMock.mockImplementation((key: string) => FLAGS[key] ?? null);
    redisMock.redis.hGetAll.mockImplementation(async (key: string) => staleHashes.get(key) ?? {});
    redisMock.redis.get.mockResolvedValue(null);
    redisMock.redis.eval.mockResolvedValue(1);
  });

  afterEach(() => {
    vi.useRealTimers();
    resetEnv();
    delete FLAGS['image-metrics-anon-guard'];
    FLAGS['image-metrics-ssr-guard'] = true;
  });

  it('a signed-out client read of a cold id answers unknown without querying ClickHouse', async () => {
    const value = await read(400, anonPageRead);

    expect(value[400]).toBeUndefined();
    expect(ch.query).not.toHaveBeenCalled();
  });

  it('a signed-out client read serves a cached id and queues no refresh for it', async () => {
    stale(401);

    expect((await read(401, anonPageRead))[401]?.reactionLike).toBe(3);
    // The refresher batches for 1s before it runs.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(ch.query).not.toHaveBeenCalled();
  });

  it('a signed-in client read still reads ClickHouse', async () => {
    expect((await read(402, signedInPageRead))[402]?.reactionLike).toBe(11);
    expect(ch.query).toHaveBeenCalledTimes(1);
  });

  it("the browser's fill-in still reads ClickHouse for a signed-out viewer", async () => {
    expect((await read(403, anonFillIn))[403]?.reactionLike).toBe(11);
    expect(ch.query).toHaveBeenCalledTimes(1);
  });

  it('flag off: a signed-out client read reads ClickHouse as before', async () => {
    FLAGS['image-metrics-anon-guard'] = false;

    expect((await read(404, anonPageRead))[404]?.reactionLike).toBe(11);
    expect(ch.query).toHaveBeenCalledTimes(1);
  });

  it('image-metrics-ssr-guard off: the anon guard does nothing, as the fill-in it relies on is off', async () => {
    FLAGS['image-metrics-ssr-guard'] = false;

    expect((await read(405, anonPageRead))[405]?.reactionLike).toBe(11);
    expect(ch.query).toHaveBeenCalledTimes(1);
  });
});
