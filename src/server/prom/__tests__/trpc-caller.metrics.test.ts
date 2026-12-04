import { instrumentationRegistry } from '@civitai/telemetry/client';
import type client from 'prom-client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The recording is switched on by TRPC_CALLER_METRICS, read when the module loads.
vi.hoisted(() => {
  process.env.TRPC_CALLER_METRICS = 'true';
});

import {
  recordTrpcCaller,
  safeClassifyTrpcCaller,
  trpcRequestShape,
  TRPC_CALLER_CALLS_METRIC,
  TRPC_CALLER_CLASSES,
  TRPC_CALLER_SECONDS_METRIC,
} from '~/server/prom/trpc-caller.metrics';

type Row = { value: number; labels: Record<string, string> };

async function rows(name: string): Promise<Row[]> {
  const metric = instrumentationRegistry.getSingleMetric(name) as
    | client.Counter<string>
    | undefined;
  return metric ? ((await metric.get()).values as Row[]) : [];
}

describe('classifyTrpcCaller', () => {
  it('no input ever produces a value outside the five classes', () => {
    const allowed = new Set<string>(TRPC_CALLER_CLASSES);
    const inputs: unknown[] = [
      {},
      { cache: undefined },
      { cache: null },
      { userAgent: 42 },
      { userAgent: { toString: () => 'curl' } },
      { userAgent: [] },
      { apiKeyId: 0 },
      { user: 0, userAgent: 'x' },
      { userAgent: 'internal' },
      { userAgent: 'session' },
      { userAgent: '\u0000￿' },
    ];
    for (const input of inputs) {
      const out = safeClassifyTrpcCaller(input as never);
      expect(allowed.has(out), JSON.stringify(input)).toBe(true);
    }
    // A context whose getters throw cannot throw into the request path.
    const hostile = Object.defineProperty({}, 'cache', {
      get() {
        throw new Error('boom');
      },
    });
    expect(safeClassifyTrpcCaller(hostile as never)).toBe('anon_tool_ua');
  });
});

describe('recordTrpcCaller', () => {
  beforeEach(async () => {
    for (const name of [TRPC_CALLER_SECONDS_METRIC, TRPC_CALLER_CALLS_METRIC]) {
      const metric = instrumentationRegistry.getSingleMetric(name) as client.Counter | undefined;
      await metric?.get(); // fold any pending calls in, then clear them
      metric?.reset();
    }
  });

  it('a negative or non-finite duration adds nothing to its pair', async () => {
    recordTrpcCaller('a.b', 'session', -1);
    recordTrpcCaller('a.b', 'session', Number.NaN);
    recordTrpcCaller('a.b', 'session', Number.POSITIVE_INFINITY);
    recordTrpcCaller('a.b', 'session', 0.5);
    expect(await rows(TRPC_CALLER_SECONDS_METRIC)).toEqual([
      {
        value: 0.5,
        labels: { path: 'a.b', caller: 'session', method: '-', batch: '-', credential: '-' },
      },
    ]);
  });

  it('a second scrape adds only the seconds recorded since the first', async () => {
    recordTrpcCaller('a.b', 'anon_tool_ua', 0.5);
    expect(await rows(TRPC_CALLER_SECONDS_METRIC)).toEqual([
      {
        value: 0.5,
        labels: { path: 'a.b', caller: 'anon_tool_ua', method: '-', batch: '-', credential: '-' },
      },
    ]);
    expect(await rows(TRPC_CALLER_SECONDS_METRIC)).toEqual([
      {
        value: 0.5,
        labels: { path: 'a.b', caller: 'anon_tool_ua', method: '-', batch: '-', credential: '-' },
      },
    ]);
    recordTrpcCaller('a.b', 'anon_tool_ua', 0.25);
    expect(await rows(TRPC_CALLER_SECONDS_METRIC)).toEqual([
      {
        value: 0.75,
        labels: { path: 'a.b', caller: 'anon_tool_ua', method: '-', batch: '-', credential: '-' },
      },
    ]);
  });

  it('counts every call once, a call whose duration is dropped included', async () => {
    recordTrpcCaller('c.d', 'session', -1);
    recordTrpcCaller('c.d', 'session', Number.NaN);
    recordTrpcCaller('c.d', 'session', Number.POSITIVE_INFINITY);
    recordTrpcCaller('c.d', 'session', 0.5);
    recordTrpcCaller('c.d', 'api_key', 0.5);
    expect(await rows(TRPC_CALLER_CALLS_METRIC)).toEqual(
      expect.arrayContaining([
        {
          value: 4,
          labels: { path: 'c.d', caller: 'session', method: '-', batch: '-', credential: '-' },
        },
        {
          value: 1,
          labels: { path: 'c.d', caller: 'api_key', method: '-', batch: '-', credential: '-' },
        },
      ])
    );
    expect(await rows(TRPC_CALLER_CALLS_METRIC)).toHaveLength(2);
  });

  it('scraping one counter does not drain the other', async () => {
    recordTrpcCaller('e.f', 'anon_browser', 0.25);
    recordTrpcCaller('e.f', 'anon_browser', 0.25);
    expect(await rows(TRPC_CALLER_SECONDS_METRIC)).toEqual([
      {
        value: 0.5,
        labels: { path: 'e.f', caller: 'anon_browser', method: '-', batch: '-', credential: '-' },
      },
    ]);
    expect(await rows(TRPC_CALLER_CALLS_METRIC)).toEqual([
      {
        value: 2,
        labels: { path: 'e.f', caller: 'anon_browser', method: '-', batch: '-', credential: '-' },
      },
    ]);
    recordTrpcCaller('e.f', 'anon_browser', 0.25);
    expect(await rows(TRPC_CALLER_CALLS_METRIC)).toEqual([
      {
        value: 3,
        labels: { path: 'e.f', caller: 'anon_browser', method: '-', batch: '-', credential: '-' },
      },
    ]);
    expect(await rows(TRPC_CALLER_SECONDS_METRIC)).toEqual([
      {
        value: 0.75,
        labels: { path: 'e.f', caller: 'anon_browser', method: '-', batch: '-', credential: '-' },
      },
    ]);
  });
});

describe('trpcRequestShape', () => {
  const FEED = 'model.getAll';
  const PLACEHOLDER = { method: '-', batch: '-', credential: '-' };

  // Literal expectations, one per request shape that reaches Node directly.
  it.each([
    [
      'GET, no credential',
      { method: 'GET', url: '/api/trpc/model.getAll?input=%7B%7D', headers: {} },
      { method: 'GET', batch: '0', credential: 'none' },
    ],
    [
      'GET with a session cookie',
      {
        method: 'GET',
        url: '/api/trpc/model.getAll?input=%7B%7D',
        headers: { cookie: 'a=1; __Secure-civ-token=v' },
      },
      { method: 'GET', batch: '0', credential: 'session_cookie' },
    ],
    [
      'GET with an Authorization header',
      {
        method: 'GET',
        url: '/api/trpc/model.getAll?input=%7B%7D',
        headers: { authorization: 'Bearer k' },
      },
      { method: 'GET', batch: '0', credential: 'authorization' },
    ],
    [
      'GET with a ?token= query credential',
      { method: 'GET', url: '/api/trpc/model.getAll?input=%7B%7D&token=k', headers: {} },
      { method: 'GET', batch: '0', credential: 'query_token' },
    ],
    [
      'POST, batch=1, with a session cookie',
      {
        method: 'POST',
        url: '/api/trpc/model.getAll?batch=1',
        headers: { cookie: '__Secure-civ-token=v' },
      },
      { method: 'POST', batch: '1', credential: 'session_cookie' },
    ],
  ])('%s', (_name, req, expected) => {
    expect(trpcRequestShape(FEED, 'session', req)).toEqual(expected);
  });

  it('labels every feed procedure, and a batch key with an empty value as batch 1', () => {
    for (const path of ['model.getAll', 'image.getInfinite', 'image.getImagesAsPostsInfinite']) {
      expect(
        trpcRequestShape(path, 'anon_browser', {
          method: 'HEAD',
          url: `/api/trpc/${path}?batch`,
          headers: {},
        })
      ).toEqual({ method: 'other', batch: '1', credential: 'none' });
    }
  });

  it('is the placeholder for a non-feed procedure, an internal call, or no request', () => {
    const req = { method: 'GET', url: '/api/trpc/x?batch=1', headers: { authorization: 'k' } };
    expect(trpcRequestShape('model.getById', 'session', req)).toEqual(PLACEHOLDER);
    expect(trpcRequestShape(FEED, 'internal', req)).toEqual(PLACEHOLDER);
    expect(trpcRequestShape(FEED, 'session', undefined)).toEqual(PLACEHOLDER);
  });

  it('a `batch` that is only part of another key or value is batch 0', () => {
    expect(
      trpcRequestShape(FEED, 'session', {
        method: 'GET',
        url: '/api/trpc/model.getAll?input=batch&notbatch=1',
        headers: {},
      })
    ).toEqual({ method: 'GET', batch: '0', credential: 'none' });
  });
});

describe('recordTrpcCaller with a request shape', () => {
  it('splits one path and caller into a series per shape', async () => {
    const get = { method: 'GET', batch: '0', credential: 'query_token' } as const;
    const post = { method: 'POST', batch: '1', credential: 'session_cookie' } as const;
    recordTrpcCaller('g.h', 'session', 0.5, get);
    recordTrpcCaller('g.h', 'session', 0.5, get);
    recordTrpcCaller('g.h', 'session', 0.25, post);
    recordTrpcCaller('g.h', 'session', 0.25);
    const calls = (await rows(TRPC_CALLER_CALLS_METRIC)).filter((r) => r.labels.path === 'g.h');
    expect(calls).toEqual(
      expect.arrayContaining([
        {
          value: 2,
          labels: {
            path: 'g.h',
            caller: 'session',
            method: 'GET',
            batch: '0',
            credential: 'query_token',
          },
        },
        {
          value: 1,
          labels: {
            path: 'g.h',
            caller: 'session',
            method: 'POST',
            batch: '1',
            credential: 'session_cookie',
          },
        },
        {
          value: 1,
          labels: { path: 'g.h', caller: 'session', method: '-', batch: '-', credential: '-' },
        },
      ])
    );
    expect(calls).toHaveLength(3);
  });
});
