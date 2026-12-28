import { describe, expect, it, vi } from 'vitest';
import { TRPCError } from '@trpc/server';
import { Registry } from 'prom-client';

vi.mock('~/server/trpc', () => ({ middleware: (fn: unknown) => fn }));

import {
  ensureRegisterSemanticSearchMetrics,
  timeSemanticSearch,
} from '~/server/metrics/semantic-search.metrics';

type Next = () => Promise<{ ok: true } | { ok: false; error: TRPCError }>;

async function run(reg: Registry, next: Next, rawInput?: unknown) {
  const mw = timeSemanticSearch('images', reg) as unknown as (opts: {
    next: Next;
    getRawInput: () => Promise<unknown>;
  }) => Promise<unknown>;
  return mw({ next, getRawInput: async () => rawInput });
}

async function countFor(reg: Registry, labels: { status: string; source?: string }) {
  const { values } = await ensureRegisterSemanticSearchMetrics(reg).get();
  const { status, source = 'other' } = labels;
  const match = values.find(
    (v) =>
      v.metricName === 'semantic_search_request_seconds_count' &&
      v.labels.index === 'images' &&
      v.labels.status === status &&
      v.labels.source === source
  );
  return match?.value ?? 0;
}

describe('timeSemanticSearch', () => {
  it('records a success under status ok', async () => {
    const reg = new Registry();
    await run(reg, async () => ({ ok: true }));
    expect(await countFor(reg, { status: 'ok' })).toBe(1);
  });

  it('records a refusal under its tRPC code, so rate limits and gateway errors show on the dashboard', async () => {
    const reg = new Registry();
    await run(reg, async () => ({
      ok: false,
      error: new TRPCError({ code: 'TOO_MANY_REQUESTS' }),
    }));
    await run(reg, async () => ({ ok: false, error: new TRPCError({ code: 'BAD_GATEWAY' }) }));
    expect(await countFor(reg, { status: 'TOO_MANY_REQUESTS' })).toBe(1);
    expect(await countFor(reg, { status: 'BAD_GATEWAY' })).toBe(1);
    expect(await countFor(reg, { status: 'ok' })).toBe(0);
  });

  it("times the Similar tab's searches under their own source, refusals included", async () => {
    const reg = new Registry();
    const similar = { imageId: 1, source: 'similar-tab' };
    await run(reg, async () => ({ ok: true }), similar);
    await run(
      reg,
      async () => ({ ok: false, error: new TRPCError({ code: 'TOO_MANY_REQUESTS' }) }),
      similar
    );
    await run(reg, async () => ({ ok: true }), { imageId: 1 });
    expect(await countFor(reg, { status: 'ok', source: 'similar-tab' })).toBe(1);
    expect(await countFor(reg, { status: 'TOO_MANY_REQUESTS', source: 'similar-tab' })).toBe(1);
    expect(await countFor(reg, { status: 'ok' })).toBe(1);
  });

  it('files a source off the list under other, so client input cannot add series', async () => {
    const reg = new Registry();
    await run(reg, async () => ({ ok: true }), { query: 'fox', source: 'made-up' });
    await run(reg, async () => ({ ok: true }), { query: 'fox', source: { nested: 1 } });
    expect(await countFor(reg, { status: 'ok' })).toBe(2);
    expect(await countFor(reg, { status: 'ok', source: 'made-up' })).toBe(0);
  });
});
