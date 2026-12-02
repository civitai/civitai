import promClient from 'prom-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loggingMock } from '~/__tests__/mocks/logging.mock';

/**
 * The external prompt check sends the same request once more when the provider answers 5xx, inside
 * the one timeout budget, and fails closed (throws) when that fails too. Nothing else is retried.
 */

const env = vi.hoisted(() => ({
  EXTERNAL_MODERATION_ENDPOINT: 'https://moderation.example/v1/moderations' as string,
  EXTERNAL_MODERATION_TOKEN: 'tok' as string,
  EXTERNAL_MODERATION_THRESHOLD: 0.5,
  EXTERNAL_MODERATION_TIMEOUT_MS: 5000,
  EXTERNAL_MODERATION_CATEGORIES: undefined as Record<string, string> | undefined,
}));
vi.mock('~/env/server', () => ({ env }));

import { extModeration } from '~/server/integrations/moderation';

const ok = (flagged: boolean) => ({
  ok: true,
  status: 200,
  json: async () => ({ results: [{ flagged, category_scores: {}, categories: {} }] }),
});
const failed = (status: number) => ({
  ok: false,
  status,
  statusText: 'Error',
  text: async () => 'upstream error',
});
const hang = (_url: string, opts: RequestInit) =>
  new Promise((_resolve, reject) => {
    opts.signal?.addEventListener('abort', () => reject((opts.signal as AbortSignal).reason));
  });

/** Per fetch call, whether its signal had already aborted when it was made. */
let abortedAtCall: boolean[] = [];

function stubFetch(...answers: Array<unknown | ((url: string, opts: RequestInit) => unknown)>) {
  const fetchMock = vi.fn(async (url: string, opts: RequestInit) => {
    abortedAtCall.push(!!opts.signal?.aborted);
    // As fetch does: a request sent on an already-aborted signal rejects with its reason.
    if (opts.signal?.aborted) throw opts.signal.reason;
    const next = answers[fetchMock.mock.calls.length - 1];
    if (typeof next === 'function') return next(url, opts);
    if (next instanceof Error) throw next;
    return next;
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/** Observations across every series of the classifier-call duration histogram. */
async function observations() {
  const metric = promClient.register.getSingleMetric(
    'civitai_app_external_moderation_duration_seconds'
  );
  if (!metric) throw new Error('duration histogram is not registered');
  return ((await metric.get()).values as Array<{ metricName?: string; value: number }>)
    .filter((v) => v.metricName?.endsWith('_count'))
    .reduce((sum, v) => sum + v.value, 0);
}

const retryLogs = () =>
  loggingMock.logToAxiom.mock.calls
    .map(([data]) => data as { name?: string; outcome?: string })
    .filter((d) => d.name === 'external-moderation-retry')
    .map((d) => d.outcome);

afterEach(() => {
  abortedAtCall = [];
  vi.unstubAllGlobals();
  loggingMock.logToAxiom.mockClear();
  env.EXTERNAL_MODERATION_TIMEOUT_MS = 5000;
});

describe('external prompt check on a provider 5xx', () => {
  it('sends the same request once more and returns its verdict', async () => {
    const fetchMock = stubFetch(failed(500), ok(true));

    await expect(extModeration.moderatePrompt('a cat')).resolves.toMatchObject({ flagged: true });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [first, second] = fetchMock.mock.calls.map(([url, opts]) => ({
      url,
      body: opts.body,
      signal: opts.signal,
    }));
    // The same signal: both attempts share one timeout budget.
    expect(second).toEqual(first);
    expect(retryLogs()).toEqual(['retried-ok']);
  });

  it('fails closed when the second attempt is a 5xx too', async () => {
    const fetchMock = stubFetch(failed(500), failed(502));

    await expect(extModeration.moderatePrompt('a cat')).rejects.toThrow(/502/);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(retryLogs()).toEqual(['retried-failed']);
  });

  // The delay is 100-300 ms, so these two budgets pin which step the deadline lands on.
  it('fails closed when the budget runs out during the delay', async () => {
    env.EXTERNAL_MODERATION_TIMEOUT_MS = 20;
    stubFetch(failed(503), ok(false));
    const started = performance.now();

    await expect(extModeration.moderatePrompt('a cat')).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    // The delay is at least 100 ms, so finishing sooner means the deadline cut it short.
    expect(performance.now() - started).toBeLessThan(95);
    // The delay ends with the deadline, and the resend goes out on the aborted signal, so no
    // second request reaches the provider.
    expect(abortedAtCall).toEqual([false, true]);
    expect(retryLogs()).toEqual(['retried-failed']);
  });

  it('fails closed when the second attempt runs past the budget', async () => {
    env.EXTERNAL_MODERATION_TIMEOUT_MS = 500;
    const fetchMock = stubFetch(failed(503), hang);

    await expect(extModeration.moderatePrompt('a cat')).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(retryLogs()).toEqual(['retried-failed']);
  });

  it('records one duration observation for a retried call', async () => {
    stubFetch(failed(500), ok(false));
    const before = await observations();

    await extModeration.moderatePrompt('a cat');

    expect((await observations()) - before).toBe(1);
  });
});

describe('external prompt check, not retried', () => {
  it('on a 4xx', async () => {
    const fetchMock = stubFetch(failed(429), ok(false));

    await expect(extModeration.moderatePrompt('a cat')).rejects.toThrow(/429/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(retryLogs()).toEqual([]);
  });

  it('on a timeout', async () => {
    env.EXTERNAL_MODERATION_TIMEOUT_MS = 25;
    const fetchMock = stubFetch(hang, ok(false));

    await expect(extModeration.moderatePrompt('a cat')).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('on a fetch failure', async () => {
    const fetchMock = stubFetch(new TypeError('fetch failed'), ok(false));

    await expect(extModeration.moderatePrompt('a cat')).rejects.toThrow('fetch failed');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('on a clean first answer (control)', async () => {
    const fetchMock = stubFetch(ok(false), ok(true));

    await expect(extModeration.moderatePrompt('a cat')).resolves.toMatchObject({ flagged: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(retryLogs()).toEqual([]);
  });
});
