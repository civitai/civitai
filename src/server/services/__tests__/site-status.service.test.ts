import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { getSiteStatus, pollSiteStatus } from '~/server/services/site-status.service';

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

    expect(redisMock.redis.packed.set).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ dot: 'red' }),
      { EX: expect.any(Number) }
    );
    expect(await getSiteStatus()).toEqual({ dot: 'red' });
  });

  it.each([
    ['a non-200 response', () => new Response('nope', { status: 500 })],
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
