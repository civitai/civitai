import promClient from 'prom-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loggingMock } from '~/__tests__/mocks/logging.mock';

/**
 * The external prompt check sends the same request once more when the provider answers 5xx, and
 * resends up to EXTERNAL_MODERATION_RETRIES times when an attempt runs past its own mark, never past
 * the one timeout budget, and fails closed (throws) when the last attempt fails too.
 */

const env = vi.hoisted(() => ({
  EXTERNAL_MODERATION_ENDPOINT: 'https://moderation.example/v1/moderations' as string,
  EXTERNAL_MODERATION_TOKEN: 'tok' as string,
  EXTERNAL_MODERATION_THRESHOLD: 0.5,
  EXTERNAL_MODERATION_TIMEOUT_MS: 5000,
  EXTERNAL_MODERATION_ATTEMPT_TIMEOUT_MS: 2000,
  EXTERNAL_MODERATION_RETRIES: 1,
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
async function observations(outcome?: string) {
  const metric = promClient.register.getSingleMetric(
    'civitai_app_external_moderation_duration_seconds'
  );
  if (!metric) throw new Error('duration histogram is not registered');
  return (
    (await metric.get()).values as Array<{
      metricName?: string;
      labels: Record<string, string>;
      value: number;
    }>
  )
    .filter((v) => v.metricName?.endsWith('_count'))
    .filter((v) => !outcome || v.labels.outcome === outcome)
    .reduce((sum, v) => sum + v.value, 0);
}

/** The retry counter's value for one reason and result, across sources. */
async function retryCount(reason: string, result: string) {
  const metric = promClient.register.getSingleMetric('civitai_app_external_moderation_retry_total');
  if (!metric) throw new Error('retry counter is not registered');
  return ((await metric.get()).values as Array<{ labels: Record<string, string>; value: number }>)
    .filter((v) => v.labels.reason === reason && v.labels.result === result)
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
  promClient.register.resetMetrics();
  env.EXTERNAL_MODERATION_TIMEOUT_MS = 5000;
  env.EXTERNAL_MODERATION_ATTEMPT_TIMEOUT_MS = 2000;
  env.EXTERNAL_MODERATION_RETRIES = 1;
});

describe('external prompt check on a provider 5xx', () => {
  it('sends the same request once more and returns its verdict', async () => {
    const fetchMock = stubFetch(failed(500), ok(true));

    await expect(extModeration.moderatePrompt('a cat')).resolves.toMatchObject({ flagged: true });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [first, second] = fetchMock.mock.calls.map(([url, opts]) => ({ url, body: opts.body }));
    expect(second).toEqual(first);
    expect(retryLogs()).toEqual(['retried-ok']);
    expect(await retryCount('server_error', 'ok')).toBe(1);
  });

  it('fails closed when the second attempt is a 5xx too', async () => {
    const fetchMock = stubFetch(failed(500), failed(502));

    await expect(extModeration.moderatePrompt('a cat')).rejects.toThrow(/502/);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(retryLogs()).toEqual(['retried-failed']);
    expect(await retryCount('server_error', 'failed')).toBe(1);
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

describe('external prompt check when the first attempt times out', () => {
  it('sends the same request once more and returns its verdict', async () => {
    env.EXTERNAL_MODERATION_TIMEOUT_MS = 200;
    env.EXTERNAL_MODERATION_ATTEMPT_TIMEOUT_MS = 100;
    const fetchMock = stubFetch(hang, ok(true));

    await expect(extModeration.moderatePrompt('a cat')).resolves.toMatchObject({ flagged: true });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [first, second] = fetchMock.mock.calls.map(([url, opts]) => ({ url, body: opts.body }));
    expect(second).toEqual(first);
    expect(retryLogs()).toEqual(['retried-ok']);
    expect(await retryCount('timeout', 'ok')).toBe(1);
  });

  it('fails closed with the timeout, inside the one budget, when the resend times out too', async () => {
    env.EXTERNAL_MODERATION_TIMEOUT_MS = 1000;
    env.EXTERNAL_MODERATION_ATTEMPT_TIMEOUT_MS = 500;
    const fetchMock = stubFetch(hang, hang);
    const started = performance.now();

    await expect(extModeration.moderatePrompt('a cat')).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Both attempts together end at the one 1000 ms deadline; a resend with a fresh full timeout
    // would end at ~1500 ms.
    expect(performance.now() - started).toBeLessThan(1350);
    expect(retryLogs()).toEqual(['retried-failed']);
    expect(await retryCount('timeout', 'failed')).toBe(1);
  });

  it("resends when the first answer's body stalls past the first attempt", async () => {
    env.EXTERNAL_MODERATION_TIMEOUT_MS = 200;
    env.EXTERNAL_MODERATION_ATTEMPT_TIMEOUT_MS = 100;
    const stalledBody = (_url: string, opts: RequestInit) => ({
      ok: true,
      status: 200,
      json: () => hang(_url, opts),
    });
    const fetchMock = stubFetch(stalledBody, ok(true));

    await expect(extModeration.moderatePrompt('a cat')).resolves.toMatchObject({ flagged: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not resend a second time when the resend answers 5xx', async () => {
    env.EXTERNAL_MODERATION_TIMEOUT_MS = 200;
    env.EXTERNAL_MODERATION_ATTEMPT_TIMEOUT_MS = 100;
    const fetchMock = stubFetch(hang, failed(503), ok(false));

    await expect(extModeration.moderatePrompt('a cat')).rejects.toThrow(/503/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('records one ok duration observation for a call that was ok after the resend', async () => {
    env.EXTERNAL_MODERATION_TIMEOUT_MS = 200;
    env.EXTERNAL_MODERATION_ATTEMPT_TIMEOUT_MS = 100;
    stubFetch(hang, ok(false));
    const before = await observations('ok');

    await extModeration.moderatePrompt('a cat');

    expect((await observations('ok')) - before).toBe(1);
    expect(await observations('timeout')).toBe(0);
  });
});

describe('external prompt check attempt knobs', () => {
  it('cuts a stalled attempt at its own mark and uses the resend verdict', async () => {
    env.EXTERNAL_MODERATION_TIMEOUT_MS = 4000;
    env.EXTERNAL_MODERATION_ATTEMPT_TIMEOUT_MS = 150;
    const fetchMock = stubFetch(hang, ok(true));
    const started = performance.now();

    await expect(extModeration.moderatePrompt('a cat')).resolves.toMatchObject({ flagged: true });
    // Cut at the 150 ms attempt mark, well inside the 4000 ms budget.
    expect(performance.now() - started).toBeLessThan(1500);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await observations('ok')).toBe(1);
    expect(await observations('timeout')).toBe(0);
    expect(await retryCount('timeout', 'ok')).toBe(1);
  });

  it('fails closed with the timeout at the shared deadline when every attempt stalls', async () => {
    env.EXTERNAL_MODERATION_TIMEOUT_MS = 600;
    env.EXTERNAL_MODERATION_ATTEMPT_TIMEOUT_MS = 150;
    const fetchMock = stubFetch(hang, hang, ok(false));
    const started = performance.now();

    await expect(extModeration.moderatePrompt('a cat')).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // The last attempt runs to the 600 ms deadline, as a call with no resend would.
    const elapsed = performance.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(580);
    expect(elapsed).toBeLessThan(1500);
    expect(await observations('timeout')).toBe(1);
    expect(await retryCount('timeout', 'failed')).toBe(1);
  });

  it('resends up to EXTERNAL_MODERATION_RETRIES times, inside the one budget', async () => {
    env.EXTERNAL_MODERATION_TIMEOUT_MS = 1000;
    env.EXTERNAL_MODERATION_ATTEMPT_TIMEOUT_MS = 150;
    env.EXTERNAL_MODERATION_RETRIES = 2;
    const fetchMock = stubFetch(hang, hang, ok(true));

    await expect(extModeration.moderatePrompt('a cat')).resolves.toMatchObject({ flagged: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(await observations()).toBe(1);
    expect(await retryCount('timeout', 'ok')).toBe(1);
  });

  it('stops at the shared deadline even with resends left', async () => {
    env.EXTERNAL_MODERATION_TIMEOUT_MS = 400;
    env.EXTERNAL_MODERATION_ATTEMPT_TIMEOUT_MS = 300;
    env.EXTERNAL_MODERATION_RETRIES = 2;
    const fetchMock = stubFetch(hang, hang, hang);
    const started = performance.now();

    await expect(extModeration.moderatePrompt('a cat')).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(performance.now() - started).toBeLessThan(1500);
  });

  it('with EXTERNAL_MODERATION_RETRIES=0, makes one attempt on the whole deadline', async () => {
    env.EXTERNAL_MODERATION_TIMEOUT_MS = 400;
    env.EXTERNAL_MODERATION_ATTEMPT_TIMEOUT_MS = 100;
    env.EXTERNAL_MODERATION_RETRIES = 0;
    const fetchMock = stubFetch(hang, ok(true));
    const started = performance.now();

    await expect(extModeration.moderatePrompt('a cat')).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Ran to the 400 ms deadline, not the 100 ms attempt mark.
    expect(performance.now() - started).toBeGreaterThanOrEqual(380);
    expect(retryLogs()).toEqual([]);
  });

  it('with EXTERNAL_MODERATION_RETRIES=0, still resends once on a 5xx', async () => {
    env.EXTERNAL_MODERATION_RETRIES = 0;
    const fetchMock = stubFetch(failed(503), ok(false));

    await expect(extModeration.moderatePrompt('a cat')).resolves.toMatchObject({ flagged: false });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('external prompt check, not retried', () => {
  it('on a 4xx', async () => {
    const fetchMock = stubFetch(failed(429), ok(false));

    await expect(extModeration.moderatePrompt('a cat')).rejects.toThrow(/429/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(retryLogs()).toEqual([]);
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
