import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { getSiteStatus, pollSiteStatus } from '~/server/services/site-status.service';
import { SITE_STATUS_STALE_MS } from '~/shared/utils/site-status';

const store = new Map<string, unknown>();
let statusResponse: () => Response;
const signals: unknown[] = [];

beforeEach(() => {
  store.clear();
  signals.length = 0;
  redisMock.redis.packed.get.mockImplementation(async (key: string) => store.get(key) ?? null);
  redisMock.redis.packed.set.mockImplementation(async (key: string, value: unknown) => {
    store.set(key, value);
    return 'OK';
  });
  // Both the status page and the signals hub are reached over fetch: the network boundary.
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('status.civitai.com')) return statusResponse();
      if (url.includes('/topics/site-status/signals/')) {
        signals.push(JSON.parse(String(init?.body)));
        return new Response('{}', { status: 200 });
      }
      throw new Error(`unexpected fetch ${url}`);
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const respond = (overall: string, status = 200) => {
  statusResponse = () => new Response(JSON.stringify({ overall, incidents: [] }), { status });
};

async function poll(overall: string) {
  respond(overall);
  return pollSiteStatus();
}

describe('pollSiteStatus', () => {
  it('broadcasts only when the shown dot changes', async () => {
    for (const overall of ['up', 'down', 'down', 'up', 'up']) await poll(overall);

    expect(signals).toEqual([{ dot: 'red' }, { dot: null }]);
    expect(await getSiteStatus()).toEqual({ dot: null });
  });

  it('stores state with an expiry', async () => {
    await poll('down');

    const [, value, options] = redisMock.redis.packed.set.mock.lastCall!;
    expect(value).toMatchObject({ dot: 'red' });
    // Must outlive the stale window, or a stopped poller reads as missing rather than stale.
    expect(options.EX).toBeGreaterThan(SITE_STATUS_STALE_MS / 1000);
    expect(await getSiteStatus()).toEqual({ dot: 'red' });
  });

  it.each([
    // A parseable body, so only the status check stands between it and a stored read.
    ['a non-200 response', () => new Response(JSON.stringify({ overall: 'up' }), { status: 500 })],
    [
      'an unrecognised overall',
      () => new Response(JSON.stringify({ overall: 'on-fire' }), { status: 200 }),
    ],
  ])('keeps the last state and sends nothing on %s', async (_, response) => {
    await poll('down');
    const before = [...store.entries()];
    signals.length = 0;

    statusResponse = response;
    await expect(pollSiteStatus()).rejects.toThrow();

    expect([...store.entries()]).toEqual(before);
    expect(signals).toEqual([]);
    expect(await getSiteStatus()).toEqual({ dot: 'red' });
  });
});
