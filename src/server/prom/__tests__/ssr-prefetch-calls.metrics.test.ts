import { instrumentationRegistry } from '@civitai/telemetry/client';
import type client from 'prom-client';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  recordSsrPrefetchCall,
  SSR_PREFETCH_CALLS_METRIC,
  ssrPrefetchRequest,
  ssrPrefetchViewer,
} from '~/server/prom/ssr-prefetch-calls.metrics';

type Row = { value: number; labels: Record<string, string> };

async function rows(): Promise<Row[]> {
  const metric = instrumentationRegistry.getSingleMetric(SSR_PREFETCH_CALLS_METRIC) as
    | client.Counter<string>
    | undefined;
  return metric ? ((await metric.get()).values as Row[]) : [];
}

beforeEach(() => {
  (instrumentationRegistry.getSingleMetric(SSR_PREFETCH_CALLS_METRIC) as client.Counter)?.reset();
});

describe('ssrPrefetchViewer', () => {
  it.each([
    [{}, 'anon'],
    [{ user: null }, 'anon'],
    [{ user: { id: 1 } }, 'session'],
    [{ user: { id: 1 }, apiKeyId: 9 }, 'api_key'],
    [{ apiKeyId: 0 }, 'api_key'],
    [{ subject: 'oauth-client' }, 'api_key'],
    [{ apiKeyId: null, subject: null, user: { id: 1 } }, 'session'],
  ])('%j -> %s', (input, expected) => {
    expect(ssrPrefetchViewer(input as never)).toBe(expected);
  });
});

describe('ssrPrefetchRequest', () => {
  it.each([
    [undefined, 'none'],
    [null, 'none'],
    [{ url: '/models/1' }, 'none'], // no headers: not a request
    [{ url: '/models/1/name', headers: {} }, 'document'],
    [{ url: '/_next/data/build/models/1.json', headers: {} }, 'next_data'],
    [{ url: '/models/1', headers: { 'x-nextjs-data': '1' } }, 'next_data'],
    [{ url: '/api/page-data/model/1', headers: {} }, 'api'],
    [{ url: '/api/trpc/home.getHomeBlock', headers: {} }, 'api'],
    [{ headers: {} }, 'document'],
  ])('%j -> %s', (req, expected) => {
    expect(ssrPrefetchRequest(req as never)).toBe(expected);
  });
});

describe('recordSsrPrefetchCall', () => {
  it('counts one per call under its path, viewer, request and verified bot class', async () => {
    const doc = { url: '/models/1/x', headers: {} };
    recordSsrPrefetchCall('image.getInfinite', { user: null, req: doc });
    recordSsrPrefetchCall('image.getInfinite', { user: null, req: doc });
    recordSsrPrefetchCall('image.getInfinite', {
      user: { id: 3 },
      req: { url: '/_next/data/b/models/1.json', headers: {} },
    });
    recordSsrPrefetchCall('model.getById', {
      user: null,
      req: { url: '/models/1', headers: { 'x-civitai-verified-bot': 'googlebot' } },
    });
    // An unrecognised bot header value is not a label value.
    recordSsrPrefetchCall('model.getById', {
      user: null,
      req: { url: '/models/1', headers: { 'x-civitai-verified-bot': 'evilbot' } },
    });

    const byKey = Object.fromEntries(
      (await rows()).map((r) => [
        `${r.labels.path} ${r.labels.viewer} ${r.labels.request} ${r.labels.bot_class}`,
        r.value,
      ])
    );
    expect(byKey).toEqual({
      'image.getInfinite anon document none': 2,
      'image.getInfinite session next_data none': 1,
      'model.getById anon document googlebot': 1,
      'model.getById anon document none': 1,
    });
  });

  it('never throws on a hostile context', () => {
    const hostile = Object.defineProperty({}, 'user', {
      get() {
        throw new Error('boom');
      },
    });
    expect(() => recordSsrPrefetchCall('a.b', hostile as never)).not.toThrow();
  });
});
