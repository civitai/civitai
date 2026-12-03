import { instrumentationRegistry } from '@civitai/telemetry/client';
import type client from 'prom-client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The counter registers only when TRPC_CALLER_METRICS is on, read when the module loads.
vi.hoisted(() => {
  process.env.TRPC_CALLER_METRICS = 'true';
});

import {
  clientBuildBucket,
  inputCallBucket,
  procedureCount,
  recordTrpcAnonBatch,
  refererBucket,
  REFERER_BUCKETS,
  requestHosts,
  TRPC_ANON_BATCH_METRIC,
  uaFamily,
  UA_FAMILIES,
} from '~/server/prom/trpc-anon-batch-attribution.metrics';

type Row = { value: number; labels: Record<string, string> };

async function rows(): Promise<Row[]> {
  const metric = instrumentationRegistry.getSingleMetric(TRPC_ANON_BATCH_METRIC) as
    | client.Counter<string>
    | undefined;
  return metric ? ((await metric.get()).values as Row[]) : [];
}

const CHROME =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const EDGE = `${CHROME} Edg/131.0.2903.70`;
const OPERA = `${CHROME} OPR/115.0.0.0`;
const FIREFOX = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0';
const SAFARI =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15';
const IOS_CHROME =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1';
const IOS_FIREFOX =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/133.0 Mobile/15E148 Safari/605.1.15';
const IOS_EDGE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 EdgiOS/131.2903.68 Mobile/15E148 Safari/605.1.15';
const ANDROID_EDGE =
  'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 EdgA/131.0.2903.87';
const HEADLESS =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36';
const GOOGLEBOT = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
const CUBOT_PHONE =
  'Mozilla/5.0 (Linux; Android 11; CUBOT_X30) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

describe('uaFamily', () => {
  it.each([
    [CHROME, 'chrome'],
    [IOS_CHROME, 'chrome'],
    [CUBOT_PHONE, 'chrome'],
    [EDGE, 'edge'],
    [IOS_EDGE, 'edge'],
    [ANDROID_EDGE, 'edge'],
    [FIREFOX, 'firefox'],
    [IOS_FIREFOX, 'firefox'],
    [SAFARI, 'safari'],
    [HEADLESS, 'headless'],
    [GOOGLEBOT, 'bot'],
    ['Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)', 'bot'],
    ['python-requests/2.31.0', 'script'],
    ['node', 'script'],
    ['axios/1.7.7', 'script'],
    ['curl/8.5.0', 'script'],
    ['', 'empty'],
    ['   ', 'empty'],
    [undefined, 'empty'],
    [null, 'empty'],
    [OPERA, 'other'],
    ['Mozilla/5.0 (compatible; MSIE 10.0; Windows NT 6.1; Trident/6.0)', 'other'],
  ] as const)('%s -> %s', (ua, expected) => {
    expect(uaFamily(ua)).toBe(expected);
  });

  it('reads the first value of a repeated header', () => {
    expect(uaFamily([FIREFOX, CHROME])).toBe('firefox');
  });

  it('never returns a value outside UA_FAMILIES', () => {
    const allowed = new Set<string>(UA_FAMILIES);
    for (const ua of ['x', '\u0000', 'Mozilla/5.0', 'bot', [] as string[], 'a'.repeat(5000)]) {
      expect(allowed.has(uaFamily(ua))).toBe(true);
    }
  });
});

describe('refererBucket', () => {
  const own = new Set(['site.test', 'alias.test']);
  it.each([
    ['https://site.test/', 'root'],
    ['https://site.test', 'root'],
    ['https://site.test/?view=feed', 'root'],
    ['https://site.test/images', 'images'],
    ['https://site.test/images/123456', 'images'],
    ['https://site.test/images?sort=Newest', 'images'],
    ['https://SITE.test/images', 'images'],
    ['https://alias.test/models/42/some-model', 'models'],
    ['https://site.test/models', 'models'],
    ['https://site.test/user/someone', 'user'],
    ['https://site.test/user/someone/images', 'user'],
    ['https://site.test/posts/9', 'posts'],
    ['https://site.test/posts', 'posts'],
    ['https://site.test/imagesx', 'other'],
    ['https://site.test/user', 'other'],
    ['https://site.test/articles/1', 'other'],
    ['https://elsewhere.test/images', 'external'],
    ['https://site.test.elsewhere.test/images', 'external'],
    ['android-app://com.google.android.gm/', 'external'],
    ['not a url', 'invalid'],
    ['', 'none'],
    [undefined, 'none'],
    [null, 'none'],
  ] as const)('%s -> %s', (referer, expected) => {
    expect(refererBucket(referer, own)).toBe(expected);
  });

  it('never returns a value outside REFERER_BUCKETS', () => {
    const allowed = new Set<string>(REFERER_BUCKETS);
    for (const r of ['//', 'https://', 'https://site.test/%E0%A4%A', ['x', 'y'], 'file:///etc']) {
      expect(allowed.has(refererBucket(r, own))).toBe(true);
    }
  });
});

describe('requestHosts', () => {
  it('reads host and the first x-forwarded-host, lower-cased', () => {
    expect([
      ...requestHosts({ host: 'Site.Test', 'x-forwarded-host': 'Alias.Test, proxy.test' }),
    ]).toEqual(['site.test', 'alias.test']);
  });
  it('is empty without either header', () => {
    expect([...requestHosts({})]).toEqual([]);
    expect([...requestHosts(undefined)]).toEqual([]);
  });
  it('makes a referer on the request host same-site and any other host external', () => {
    const own = requestHosts({ host: 'site.test' });
    expect(refererBucket('https://site.test/posts/1', own)).toBe('posts');
    expect(refererBucket('https://other.test/posts/1', own)).toBe('external');
  });
});

const ONE_CALL_INPUT = encodeURIComponent(
  JSON.stringify({ 0: { json: { period: 'Week', sort: 'Most Reactions', cursor: null } } })
);

function inputOf(n: number) {
  const obj: Record<string, unknown> = {};
  for (let i = 0; i < n; i++) obj[String(i)] = { json: { limit: i + 7 } };
  return encodeURIComponent(JSON.stringify(obj));
}

describe('procedureCount', () => {
  it.each([
    [`/api/trpc/image.getInfinite?batch=1&input=${ONE_CALL_INPUT}`, 'single'],
    ['/api/trpc/image.getInfinite', 'single'],
    ['/api/trpc/image.getInfinite,model.getAll?batch=1', 'multi'],
    ['/api/trpc/image.getInfinite,image.getInfinite?batch=1', 'multi'],
    ['/api/trpc/image.getInfinite%2Cuser.getCreator?batch=1', 'multi'],
    [`/api/trpc/image.getInfinite?batch=1&input=${encodeURIComponent('{"0":"a,b"}')}`, 'single'],
    ['/api/trpc/image.getInfinite?batch=1&x=a,b', 'single'],
    [undefined, 'unknown'],
    ['', 'unknown'],
  ] as const)('%s -> %s', (url, expected) => {
    expect(procedureCount(url)).toBe(expected);
  });
});

describe('inputCallBucket', () => {
  it.each([
    [`/api/trpc/image.getInfinite?batch=1&input=${ONE_CALL_INPUT}`, '1'],
    [`/api/trpc/a,b?batch=1&input=${inputOf(2)}`, '2-5'],
    [`/api/trpc/a,b,c?batch=1&input=${inputOf(3)}`, '2-5'],
    [`/api/trpc/a?batch=1&input=${inputOf(5)}`, '2-5'],
    [`/api/trpc/a?batch=1&input=${inputOf(6)}`, '6+'],
    [`/api/trpc/a?batch=1&input=${inputOf(11)}`, '6+'],
    ['/api/trpc/image.getInfinite?batch=1', 'none'],
    ['/api/trpc/image.getInfinite?batch=1&input=%7B%7D', 'none'],
    ['/api/trpc/image.getInfinite?batch=1&input=not-json', 'none'],
    ['/api/trpc/image.getInfinite?batch=1&input=%5B1%2C2%5D', 'none'],
    ['/api/trpc/image.getInfinite?batch=1&input=null', 'none'],
    [undefined, 'none'],
  ] as const)('%s -> %s', (url, expected) => {
    expect(inputCallBucket(url)).toBe(expected);
  });
});

describe('clientBuildBucket', () => {
  it.each([
    ['5.0.2100', '5.0.2100', 'current'],
    ['5.0.2099', '5.0.2100', 'older'],
    ['5.0.1500', '5.0.2100', 'older'],
    ['4.9.9999', '5.0.2100', 'older'],
    ['5.0.2101', '5.0.2100', 'other'],
    ['garbage', '5.0.2100', 'other'],
    ['unknown', '5.0.2100', 'other'],
    ['5.0.2100', undefined, 'other'],
    ['5.0.2100', 'garbage', 'other'],
    [undefined, '5.0.2100', 'none'],
    [null, '5.0.2100', 'none'],
    ['', '5.0.2100', 'none'],
  ] as const)('%s vs %s -> %s', (reported, server, expected) => {
    expect(clientBuildBucket(reported, server)).toBe(expected);
  });

  it('a repeated header counts as other', () => {
    expect(clientBuildBucket(['5.0.2100', '5.0.2100'], '5.0.2100')).toBe('other');
  });
});

describe('recordTrpcAnonBatch', () => {
  const own = new Set(['site.test']);
  const GET_BATCH = { method: 'GET', batch: '1', credential: 'none' } as const;

  function req(url: string, headers: Record<string, string> = {}) {
    return { url, headers };
  }

  beforeEach(() => {
    (instrumentationRegistry.getSingleMetric(TRPC_ANON_BATCH_METRIC) as client.Counter)?.reset();
  });

  it('records one anonymous batched GET with every label bucketed', async () => {
    recordTrpcAnonBatch(
      'image.getInfinite',
      'anon_browser',
      GET_BATCH,
      req(`/api/trpc/image.getInfinite?batch=1&input=${ONE_CALL_INPUT}`, {
        'user-agent': FIREFOX,
        referer: 'https://site.test/images',
        'x-client-version': '5.0.2099',
      }),
      own,
      '5.0.2100'
    );
    const r = await rows();
    expect(r).toEqual([
      {
        value: 1,
        labels: {
          path: 'image.getInfinite',
          procedures: 'single',
          calls: '1',
          ua_family: 'firefox',
          referer: 'images',
          client_build: 'older',
        },
      },
    ]);
  });

  it('counts a request once however many feed calls it carries', async () => {
    const r1 = req(`/api/trpc/image.getInfinite,image.getInfinite?batch=1&input=${inputOf(2)}`, {
      'user-agent': 'python-requests/2.31.0',
    });
    recordTrpcAnonBatch('image.getInfinite', 'anon_tool_ua', GET_BATCH, r1, own, '5.0.2100');
    recordTrpcAnonBatch('image.getInfinite', 'anon_tool_ua', GET_BATCH, r1, own, '5.0.2100');
    const r2 = req(`/api/trpc/image.getInfinite,image.getInfinite?batch=1&input=${inputOf(2)}`, {
      'user-agent': 'python-requests/2.31.0',
    });
    recordTrpcAnonBatch('image.getInfinite', 'anon_tool_ua', GET_BATCH, r2, own, '5.0.2100');
    expect(await rows()).toEqual([
      {
        value: 2,
        labels: {
          path: 'image.getInfinite',
          procedures: 'multi',
          calls: '2-5',
          ua_family: 'script',
          referer: 'none',
          client_build: 'none',
        },
      },
    ]);
  });

  it.each([
    ['a signed-in caller', 'session', GET_BATCH, 'image.getInfinite'],
    ['an api key caller', 'api_key', GET_BATCH, 'image.getInfinite'],
    ['an unbatched GET', 'anon_browser', { ...GET_BATCH, batch: '0' }, 'image.getInfinite'],
    ['a batched POST', 'anon_browser', { ...GET_BATCH, method: 'POST' }, 'image.getInfinite'],
    ['an unshaped call', 'anon_browser', { method: '-', batch: '-', credential: '-' }, 'x.y'],
    ['a non-feed procedure', 'anon_browser', GET_BATCH, 'user.getCreator'],
    ['no caller', undefined, GET_BATCH, 'image.getInfinite'],
    ['no shape', 'anon_browser', undefined, 'image.getInfinite'],
  ] as const)('records nothing for %s', async (_name, caller, shape, path) => {
    recordTrpcAnonBatch(
      path,
      caller,
      shape,
      req('/api/trpc/image.getInfinite?batch=1', { 'user-agent': CHROME }),
      own,
      '5.0.2100'
    );
    // Positive control in the same case: the same request as an anonymous batched GET records.
    expect(await rows()).toEqual([]);
    recordTrpcAnonBatch(
      'image.getInfinite',
      'anon_browser',
      GET_BATCH,
      req('/api/trpc/image.getInfinite?batch=1', { 'user-agent': CHROME }),
      own,
      '5.0.2100'
    );
    expect((await rows()).map((x) => x.value)).toEqual([1]);
  });

  it('never throws on an unreadable request', () => {
    expect(() =>
      recordTrpcAnonBatch('image.getInfinite', 'anon_browser', GET_BATCH, null, own, '5.0.2100')
    ).not.toThrow();
    expect(() =>
      recordTrpcAnonBatch(
        'image.getInfinite',
        'anon_browser',
        GET_BATCH,
        { headers: undefined, url: undefined },
        own,
        undefined
      )
    ).not.toThrow();
  });
});
