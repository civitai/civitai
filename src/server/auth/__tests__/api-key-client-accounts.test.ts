import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { instrumentationRegistry } from '@civitai/telemetry/client';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { serverSchema } from '~/env/server-schema';
import { CLIENT_WINDOW_SECONDS } from '~/server/auth/client-address-window';
import { recordApiKeyClientAccount } from '~/server/auth/api-key-client-accounts';
import { recordPersonalApiKeyAuthentication } from '~/server/auth/api-key-client-signals';
import {
  apiKeyMultiAccountClientCounter,
  apiKeyUsedByRejectedClientCounter,
} from '~/server/prom/api-key-client-signals.metrics';

/**
 * The multi-account client signal: one client address presenting personal API keys of several
 * different accounts within a window. The cache cluster is a hash store with TTLs behind the redis
 * mock's MULTI (HSETNX / EXPIRE / HLEN) and HGETALL; the counter is the real prom-client counter.
 */

// Fixture thresholds, set explicitly: the deployed values are configured outside this repo, and the
// code has no default to fall back on.
const THRESHOLD = 4;
const REJECTED_THRESHOLD = 7;
const LOG_NAME = 'api-key-multi-account-client';

const hashes = new Map<string, Map<string, string>>();
const ttls = new Map<string, number>();

function installHashStore() {
  hashes.clear();
  ttls.clear();
  const hashOf = (key: string) => {
    let h = hashes.get(key);
    if (!h) hashes.set(key, (h = new Map()));
    return h;
  };
  redisMock.redis.multi.mockImplementation(() => {
    const ops: Array<() => unknown> = [];
    const chain = {
      hSetNX: (key: string, field: string, value: string) => {
        ops.push(() => {
          const h = hashOf(key);
          if (h.has(field)) return 0;
          h.set(field, value);
          return 1;
        });
        return chain;
      },
      expire: (key: string, seconds: number) => {
        ops.push(() => {
          ttls.set(key, seconds);
          return 1;
        });
        return chain;
      },
      hLen: (key: string) => {
        ops.push(() => hashOf(key).size);
        return chain;
      },
      exec: async () => ops.map((op) => op()),
    };
    return chain;
  });
  redisMock.redis.hGetAll.mockImplementation(async (key: string) =>
    Object.fromEntries(hashes.get(key) ?? [])
  );
}

const fromAddress = (address: string) =>
  ({ headers: { 'cf-connecting-ip': address, 'cf-ray': 'test-ray' }, socket: {} } as unknown);

const counterValue = async () =>
  (await apiKeyMultiAccountClientCounter.get()).values.reduce((sum, v) => sum + v.value, 0);
const signalLogs = () =>
  loggingMock.logToAxiom.mock.calls
    .map((call: unknown[]) => call[0] as Record<string, unknown>)
    .filter((payload: Record<string, unknown>) => payload?.name === LOG_NAME);

// Documentation-range addresses; user and key ids pairwise distinct so a log names its source.
const CLIENT = '203.0.113.7';
const OTHER_CLIENT = '198.51.100.23';
const A = { userId: 401, apiKeyId: 9401 };
const B = { userId: 402, apiKeyId: 9402 };
const C = { userId: 403, apiKeyId: 9403 };
const D = { userId: 404, apiKeyId: 9404 };
const E = { userId: 405, apiKeyId: 9405 };
const F = { userId: 406, apiKeyId: 9406 };
const ACCOUNTS = [A, B, C, D, E, F];

let before: number;

beforeEach(async () => {
  vi.clearAllMocks();
  setEnv({
    API_KEY_CLIENT_ACCOUNTS_THRESHOLD: THRESHOLD,
    API_KEY_REJECTED_CLIENT_THRESHOLD: REJECTED_THRESHOLD,
  });
  installHashStore();
  before = await counterValue();
});

describe('recordApiKeyClientAccount', () => {
  it('does not count or log below the threshold', async () => {
    for (const account of ACCOUNTS.slice(0, THRESHOLD - 1))
      await recordApiKeyClientAccount(fromAddress(CLIENT), account);

    // The store was written (positive control: the record ran), and the window carries a TTL.
    const [[key, accounts]] = [...hashes.entries()];
    expect(accounts.size).toBe(THRESHOLD - 1);
    expect(ttls.get(key)).toBe(CLIENT_WINDOW_SECONDS);
    expect((await counterValue()) - before).toBe(0);
    expect(signalLogs()).toHaveLength(0);
  });

  it('counts once and logs one line with the accounts and key ids when the threshold is reached', async () => {
    const reached = ACCOUNTS.slice(0, THRESHOLD);
    for (const account of reached) await recordApiKeyClientAccount(fromAddress(CLIENT), account);

    expect((await counterValue()) - before).toBe(1);
    const logs = signalLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toEqual({
      type: 'warning',
      name: LOG_NAME,
      payload: {
        clientIp: CLIENT,
        threshold: THRESHOLD,
        windowSeconds: CLIENT_WINDOW_SECONDS,
        accounts: reached,
      },
    });

    // A known account again, then one more account, in the same window: neither counts nor logs.
    await recordApiKeyClientAccount(fromAddress(CLIENT), A);
    await recordApiKeyClientAccount(fromAddress(CLIENT), ACCOUNTS[THRESHOLD]);
    expect((await counterValue()) - before).toBe(1);
    expect(signalLogs()).toHaveLength(1);
  });

  it('does not count the same account twice, even with another of its keys', async () => {
    await recordApiKeyClientAccount(fromAddress(CLIENT), A);
    await recordApiKeyClientAccount(fromAddress(CLIENT), { userId: A.userId, apiKeyId: 9999 });
    await recordApiKeyClientAccount(fromAddress(CLIENT), A);
    await recordApiKeyClientAccount(fromAddress(CLIENT), B);

    expect([...hashes.values()][0].size).toBe(2);
    expect((await counterValue()) - before).toBe(0);
    expect(signalLogs()).toHaveLength(0);
  });

  it('keeps each client address separate', async () => {
    await recordApiKeyClientAccount(fromAddress(CLIENT), A);
    await recordApiKeyClientAccount(fromAddress(CLIENT), B);
    await recordApiKeyClientAccount(fromAddress(OTHER_CLIENT), C);

    expect(hashes.size).toBe(2);
    expect((await counterValue()) - before).toBe(0);
  });

  // Abuse signals key on the edge-attested address only (client-address-window.ts).
  it.each([
    ['no address at all', { headers: {}, socket: {} }],
    [
      'an edge address header without the edge’s corroborating header',
      { headers: { 'cf-connecting-ip': CLIENT }, socket: {} },
    ],
    ['only a transport peer', { headers: {}, socket: { remoteAddress: CLIENT } }],
    ['a forwarded-for chain', { headers: { 'x-forwarded-for': CLIENT }, socket: {} }],
  ])('skips a request with %s', async (_, request) => {
    for (const account of [A, B, C]) await recordApiKeyClientAccount(request, account);

    expect(redisMock.redis.multi).not.toHaveBeenCalled();
    expect((await counterValue()) - before).toBe(0);
  });

  it.each([
    [
      'rejects',
      () => ({
        hSetNX() {
          return this;
        },
        expire() {
          return this;
        },
        hLen() {
          return this;
        },
        exec: () => Promise.reject(new Error('connection lost')),
      }),
    ],
    [
      'throws synchronously',
      () => {
        throw new Error('client closed');
      },
    ],
  ])('resolves without throwing when Redis %s', async (_, multi) => {
    redisMock.redis.multi.mockImplementation(multi as never);

    await expect(recordApiKeyClientAccount(fromAddress(CLIENT), A)).resolves.toBeUndefined();
    expect(redisMock.redis.multi).toHaveBeenCalledTimes(1);
    expect((await counterValue()) - before).toBe(0);
    expect(signalLogs()).toHaveLength(0);
  });
});

describe('recordPersonalApiKeyAuthentication', () => {
  const personal = {
    user: { id: A.userId },
    apiKeyId: A.apiKeyId,
    apiKeyType: 'User',
    subject: { type: 'apiKey' },
  };
  const flush = async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  };

  it.each([
    ['no session', null],
    ['a session with no user', { ...personal, user: null }],
    ['a system key', { ...personal, apiKeyType: 'System' }],
    ['an OAuth access token', { ...personal, apiKeyType: 'Access', subject: { type: 'oauth' } }],
    ['a key bound to an OAuth client', { ...personal, subject: { type: 'oauth' } }],
    ['a session with no key id', { ...personal, apiKeyId: null }],
  ])('ignores %s', async (_, session) => {
    recordPersonalApiKeyAuthentication(fromAddress(CLIENT), session as never);
    await flush();
    expect(redisMock.redis.multi).not.toHaveBeenCalled();
    expect(redisMock.redis.get).not.toHaveBeenCalled();
  });

  it('runs both signals for a personal API key', async () => {
    recordPersonalApiKeyAuthentication(fromAddress(CLIENT), personal as never);
    await vi.waitFor(() => {
      expect(hashes.size).toBe(1);
      expect(redisMock.redis.get).toHaveBeenCalledTimes(1);
    });
  });
});

describe('the threshold settings', () => {
  it('turn a signal off when unset: nothing recorded, no Redis call', async () => {
    setEnv({
      API_KEY_CLIENT_ACCOUNTS_THRESHOLD: undefined,
      API_KEY_REJECTED_CLIENT_THRESHOLD: undefined,
    });
    for (const account of ACCOUNTS) await recordApiKeyClientAccount(fromAddress(CLIENT), account);
    recordPersonalApiKeyAuthentication(fromAddress(CLIENT), {
      user: { id: A.userId },
      apiKeyId: A.apiKeyId,
      apiKeyType: 'User',
      subject: { type: 'apiKey' },
    } as never);
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));

    expect(redisMock.redis.multi).not.toHaveBeenCalled();
    expect(redisMock.redis.get).not.toHaveBeenCalled();
    expect(redisMock.redis.hGetAll).not.toHaveBeenCalled();
    expect((await counterValue()) - before).toBe(0);
  });

  it.each(['API_KEY_CLIENT_ACCOUNTS_THRESHOLD', 'API_KEY_REJECTED_CLIENT_THRESHOLD'] as const)(
    '%s has no default, reads empty as unset, and takes an integer of at least 2',
    (name) => {
      const field = serverSchema.shape[name];
      expect(field.parse(undefined)).toBeUndefined();
      expect(field.parse('')).toBeUndefined();
      expect(field.parse('11')).toBe(11);
      expect(() => field.parse('1')).toThrow();
      expect(() => field.parse('2.5')).toThrow();
    }
  );
});

describe('a configured window (API_KEY_CLIENT_ACCOUNTS_WINDOW_SECONDS)', () => {
  // Fixture window, not a deployed value. Pairwise distinct from the one-hour default, so a mutant
  // that ignores the setting cannot pass.
  const WINDOW = 600;
  // An instant on a window boundary of both lengths (a multiple of 3600 s).
  const BOUNDARY = 1_800_000_000_000;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    setEnv({ API_KEY_CLIENT_ACCOUNTS_WINDOW_SECONDS: WINDOW });
  });
  afterEach(() => {
    vi.useRealTimers();
    setEnv({ API_KEY_CLIENT_ACCOUNTS_WINDOW_SECONDS: undefined });
  });

  const recordAt = async (ms: number, account: { userId: number; apiKeyId: number }) => {
    vi.setSystemTime(ms);
    await recordApiKeyClientAccount(fromAddress(CLIENT), account);
  };

  it('counts the accounts of one window, with the window as TTL and in the log', async () => {
    const reached = ACCOUNTS.slice(0, THRESHOLD);
    // All inside [BOUNDARY, BOUNDARY + WINDOW), spread to its last second.
    for (const [i, account] of reached.entries())
      await recordAt(BOUNDARY + ((WINDOW - 1) * 1000 * i) / (reached.length - 1), account);

    expect(hashes.size).toBe(1);
    expect([...ttls.values()]).toEqual([WINDOW]);
    expect((await counterValue()) - before).toBe(1);
    expect(signalLogs()).toHaveLength(1);
    expect((signalLogs()[0].payload as { windowSeconds: number }).windowSeconds).toBe(WINDOW);
  });

  it('does not add up accounts of consecutive windows, which one hour would', async () => {
    // THRESHOLD accounts within one hour, split across two windows of WINDOW seconds.
    const first = ACCOUNTS.slice(0, THRESHOLD - 1);
    for (const account of first) await recordAt(BOUNDARY + 1000, account);
    await recordAt(BOUNDARY + WINDOW * 1000 + 1000, ACCOUNTS[THRESHOLD - 1]);

    expect(hashes.size).toBe(2);
    expect((await counterValue()) - before).toBe(0);
    expect(signalLogs()).toHaveLength(0);
  });

  it('keeps the one-hour window when unset', async () => {
    setEnv({ API_KEY_CLIENT_ACCOUNTS_WINDOW_SECONDS: undefined });
    const first = ACCOUNTS.slice(0, THRESHOLD - 1);
    for (const account of first) await recordAt(BOUNDARY + 1000, account);
    await recordAt(BOUNDARY + WINDOW * 1000 + 1000, ACCOUNTS[THRESHOLD - 1]);

    expect(hashes.size).toBe(1);
    expect([...ttls.values()]).toEqual([CLIENT_WINDOW_SECONDS]);
    expect((await counterValue()) - before).toBe(1);
  });

  it('takes whole minutes from one minute to one hour, and reads empty as unset', () => {
    const field = serverSchema.shape.API_KEY_CLIENT_ACCOUNTS_WINDOW_SECONDS;
    expect(field.parse(undefined)).toBeUndefined();
    expect(field.parse('')).toBeUndefined();
    expect(field.parse('60')).toBe(60);
    expect(field.parse('600')).toBe(600);
    expect(field.parse('3600')).toBe(3600);
    for (const bad of ['0', '30', '90', '3660', '7200', '600.5', 'ten'])
      expect(() => field.parse(bad), bad).toThrow();
  });
});

describe('the counters', () => {
  // /api/metrics scrapes the default registry of its own webpack graph plus the shared
  // instrumentationRegistry. The instrumentation graph reaches this module first (at pod start), so
  // a counter on a default registry is exported by no scrape.
  it.each([
    ['civitai_api_key_multi_account_client_total', apiKeyMultiAccountClientCounter],
    ['civitai_api_key_used_by_rejected_client_total', apiKeyUsedByRejectedClientCounter],
  ])(
    '%s is on the shared registry every graph scrapes, from the first scrape',
    async (name, counter) => {
      expect(instrumentationRegistry.getSingleMetric(name)).toBe(counter);
      const exposition = await instrumentationRegistry.metrics();
      expect(exposition).toMatch(new RegExp(`^${name} \\d+$`, 'm'));
    }
  );
});
