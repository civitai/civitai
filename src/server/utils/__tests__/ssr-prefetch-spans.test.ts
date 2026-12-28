import { EventEmitter } from 'events';
import { context, trace, TraceFlags, SpanStatusCode } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  NodeTracerProvider,
  SimpleSpanProcessor,
  type ReadableSpan,
} from '@opentelemetry/sdk-trace-node';
import { createServerSideHelpers } from '@trpc/react-query/server';
import type * as TrpcServerHelpers from '@trpc/react-query/server';
import { initTRPC, TRPCError } from '@trpc/server';
import * as z from 'zod';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A span per server-side helper prefetch (`ssr.prefetch <procedure path>`), so the time a page's
 * getServerSideProps spends in each prefetch is named in its trace. The spans are read back from a
 * REAL tracer provider with an in-memory exporter; with no provider registered the API tracer is a
 * no-op and every span assertion here would fail, so the first test is also the positive control.
 */

const resolved = vi.hoisted(() => ({ calls: [] as unknown[] }));
const seam = vi.hoisted(() => ({ router: undefined as unknown }));

// The seam case: the helpers a page's resolver gets come from `getServerProxySSGHelpers`. While a
// test sets `seam.router`, the tRPC helpers it builds run over that router instead of the app's;
// otherwise this is the real `createServerSideHelpers`.
vi.mock('@trpc/react-query/server', async (importOriginal) => {
  const actual = await importOriginal<typeof TrpcServerHelpers>();
  return {
    ...actual,
    createServerSideHelpers: ((opts: Record<string, unknown>) =>
      actual.createServerSideHelpers({
        ...opts,
        ...(seam.router ? { router: seam.router } : {}),
      } as never)) as typeof actual.createServerSideHelpers,
  };
});

const { traceSsrHelpers, ssrInputShape, withSsrServiceSpan, withSsrPrefetchSpan } = await import(
  '~/server/utils/ssr-prefetch-spans'
);
const { getServerProxySSGHelpers } = await import('~/server/utils/server-side-helpers');

const exporter = new InMemorySpanExporter();
let provider: NodeTracerProvider;

beforeAll(() => {
  provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  provider.register();
});

afterAll(async () => {
  await provider.shutdown();
});

beforeEach(() => {
  exporter.reset();
  resolved.calls = [];
  seam.router = undefined;
});

const spans = (): ReadableSpan[] => exporter.getFinishedSpans();
const spansNamed = (name: string) => spans().filter((s) => s.name === name);

const t = initTRPC.create();
const testRouter = t.router({
  post: t.router({
    byId: t.procedure
      .input(z.object({ postId: z.number(), withDrafts: z.boolean().optional() }))
      .query(({ input }) => {
        resolved.calls.push(input);
        return { title: `post-${input.postId}` };
      }),
    feed: t.procedure
      .input(z.object({ cursor: z.number().nullish(), take: z.number() }))
      .query(({ input }) => {
        resolved.calls.push(input);
        return { items: [input.take * 3], nextCursor: null };
      }),
    broken: t.procedure.query(() => {
      throw new TRPCError({ code: 'CONFLICT', message: 'broken-on-purpose' });
    }),
  }),
});

const helpers = () =>
  traceSsrHelpers(createServerSideHelpers({ router: testRouter, ctx: {} as never }));

describe('traceSsrHelpers', () => {
  it('opens one span per prefetch, named after the procedure, with its path and input shape', async () => {
    const ssg = helpers();
    // Keys deliberately out of order: the label sorts them.
    await ssg.post.byId.prefetch({ withDrafts: true, postId: 7731 });

    expect(spans().map((s) => s.name)).toEqual(['ssr.prefetch post.byId']);
    expect(spans()[0].attributes).toEqual({
      'ssr.prefetch.kind': 'trpc',
      'ssr.prefetch.procedure': 'post.byId',
      'ssr.prefetch.util': 'prefetch',
      'ssr.prefetch.input_shape': 'postId,withDrafts',
    });
    // Same call, same input: the procedure ran once and its result is in the query cache.
    expect(resolved.calls).toEqual([{ withDrafts: true, postId: 7731 }]);
    expect(
      ssg.queryClient.getQueryData(
        ssg.post.byId.queryOptions({ postId: 7731, withDrafts: true }).queryKey
      )
    ).toEqual({ title: 'post-7731' });
  });

  it('passes fetch results through unchanged and names each helper method', async () => {
    const ssg = helpers();
    await expect(ssg.post.byId.fetch({ postId: 512 })).resolves.toEqual({ title: 'post-512' });
    await ssg.post.feed.prefetchInfinite({ take: 4 });
    await expect(ssg.post.feed.fetchInfinite({ take: 9 })).resolves.toEqual({
      pages: [{ items: [27], nextCursor: null }],
      pageParams: [null],
    });

    expect(spans().map((s) => [s.name, s.attributes['ssr.prefetch.util']])).toEqual([
      ['ssr.prefetch post.byId', 'fetch'],
      ['ssr.prefetch post.feed', 'prefetchInfinite'],
      ['ssr.prefetch post.feed', 'fetchInfinite'],
    ]);
  });

  it('records a failed fetch on its span and rethrows the same error', async () => {
    const ssg = helpers();
    await expect(ssg.post.broken.fetch()).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'broken-on-purpose',
    });
    const [span] = spansNamed('ssr.prefetch post.broken');
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
    expect(span.attributes['ssr.prefetch.input_shape']).toBe('none');
  });

  it('opens no span for the members that run no procedure', async () => {
    const ssg = helpers();
    const options = ssg.post.byId.queryOptions({ postId: 3 });
    expect(options.queryKey).toEqual([['post', 'byId'], { input: { postId: 3 }, type: 'query' }]);
    expect(typeof ssg.dehydrate()).toBe('object');
    expect(ssg.queryClient.getQueryCache().getAll()).toEqual([]);
    expect(spans()).toEqual([]);
    expect(resolved.calls).toEqual([]);
  });

  // Invariant guard (the sampling decision is withSpan's and the SDK's, not this module's): under an
  // unsampled parent the prefetch still runs and nothing is exported.
  it('exports nothing under an unsampled parent, and the prefetch still runs', async () => {
    const ssg = helpers();
    const unsampled = trace.wrapSpanContext({
      traceId: '0af7651916cd43dd8448eb211c80319c',
      spanId: 'b7ad6b7169203331',
      traceFlags: TraceFlags.NONE,
    });
    await context.with(trace.setSpan(context.active(), unsampled), () =>
      ssg.post.byId.prefetch({ postId: 4410 })
    );
    expect(resolved.calls).toEqual([{ postId: 4410 }]);
    expect(spans()).toEqual([]);
  });
});

describe('getServerProxySSGHelpers', () => {
  it('hands pages helpers whose prefetches are traced', async () => {
    seam.router = t.router({ gallery: t.router({ cover: t.procedure.query(() => 'cover-art') }) });
    const req = { headers: { host: 'civitai.com' }, url: '/models/1', query: {}, cookies: {} };
    const res = Object.assign(new EventEmitter(), { setHeader: vi.fn(), getHeader: vi.fn() });
    const ssg = (await getServerProxySSGHelpers(
      { req, res } as never,
      null,
      {} as never
    )) as never as {
      gallery: { cover: { fetch: () => Promise<string> } };
    };
    await expect(ssg.gallery.cover.fetch()).resolves.toBe('cover-art');
    expect(spansNamed('ssr.prefetch gallery.cover').map((s) => s.attributes)).toEqual([
      {
        'ssr.prefetch.kind': 'trpc',
        'ssr.prefetch.procedure': 'gallery.cover',
        'ssr.prefetch.util': 'fetch',
        'ssr.prefetch.input_shape': 'none',
      },
    ]);
  });
});

describe('withSsrPrefetchSpan', () => {
  it('names the route it took when it is not the helper method', async () => {
    await withSsrPrefetchSpan(
      'image.getInfinite',
      'prefetchInfinite',
      { take: 2 },
      async () => 1,
      'feed-go'
    );
    expect(spansNamed('ssr.prefetch image.getInfinite').map((s) => s.attributes)).toEqual([
      {
        'ssr.prefetch.kind': 'trpc',
        'ssr.prefetch.procedure': 'image.getInfinite',
        'ssr.prefetch.util': 'prefetchInfinite',
        'ssr.prefetch.via': 'feed-go',
        'ssr.prefetch.input_shape': 'take',
      },
    ]);
  });
});

describe('withSsrServiceSpan', () => {
  it('names a service function a page calls directly, and returns its result', async () => {
    await expect(withSsrServiceSpan('getDefaultModelVersion', async () => 'v-88')).resolves.toBe(
      'v-88'
    );
    expect(spans().map((s) => [s.name, s.attributes])).toEqual([
      [
        'ssr.prefetch getDefaultModelVersion',
        { 'ssr.prefetch.kind': 'service', 'ssr.prefetch.function': 'getDefaultModelVersion' },
      ],
    ]);
  });
});

describe('ssrInputShape', () => {
  it('lists defined key names only, sorted, never a value', () => {
    expect(
      ssrInputShape({ zeta: 'secret-value-1', alpha: 41, skipped: undefined, mid: { deep: 1 } })
    ).toBe('alpha,mid,zeta');
  });

  it('drops key names that are not plain identifiers', () => {
    expect(ssrInputShape({ 'a b': 1, 'x=1&y': 2, ok_key: 3 })).toBe('ok_key');
  });

  it('caps the list at 16 names', () => {
    const input = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [`k${String(i).padStart(2, '0')}`, i])
    );
    expect(ssrInputShape(input)).toBe(
      'k00,k01,k02,k03,k04,k05,k06,k07,k08,k09,k10,k11,k12,k13,k14,k15,…'
    );
  });

  it.each([
    [undefined, 'none'],
    [null, 'none'],
    [[1, 2], 'array'],
    [42, 'number'],
    ['text-input', 'string'],
    [{}, 'empty'],
    [{ gone: undefined }, 'empty'],
  ])('labels %j as %s', (input, label) => {
    expect(ssrInputShape(input)).toBe(label);
  });
});
