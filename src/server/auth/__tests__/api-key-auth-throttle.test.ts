import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import type * as CivitaiAuth from '@civitai/auth';
import type * as CivitaiRedis from '@civitai/redis';
import type * as FliptClient from '~/server/flipt/client';

/**
 * The failed-API-key-authentication throttle (api-key-auth-throttle.ts): what counts as a failure,
 * per address and per network, when a source is throttled and for how long, and what each mode
 * does with it. The cache cluster is the fake store with expiry; the flag is the one boundary
 * answer; the counters are the real prom-client counters.
 */

const mode = vi.hoisted(() => {
  // The key hash's salt: the auth package reads it once, from the process environment.
  process.env.NEXTAUTH_SECRET = 'api-key-auth-throttle-test-salt';
  return { variant: null as string | null };
});
// The key holder, as the auth package's shared session cache holds it: a live key resolves to this
// user without the hub.
const KEY_HOLDER = { id: 4100, username: 'key-holder', bannedAt: null };
vi.mock('@civitai/redis', async (importOriginal) => ({
  ...(await importOriginal<typeof CivitaiRedis>()),
  createCacheRedis: () => ({
    packed: { get: async (key: string) => (key.endsWith(`:${KEY_HOLDER.id}`) ? KEY_HOLDER : null) },
  }),
}));
// AUTH_INTERNAL_TOKEN comes from the auth package's env, which memoizes: it is answered from here so a
// test can set, blank and unset it.
const authEnv = vi.hoisted(() => ({ internalToken: undefined as string | undefined }));
vi.mock('@civitai/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof CivitaiAuth>();
  return {
    ...actual,
    loadAuthEnv: () => ({ ...actual.loadAuthEnv(), AUTH_INTERNAL_TOKEN: authEnv.internalToken }),
  };
});
vi.mock('~/server/flipt/client', async (importOriginal) => {
  const actual = await importOriginal<typeof FliptClient>();
  return {
    ...actual,
    getFliptVariantDetailSync: (flag: string) =>
      flag === actual.FLIPT_FEATURE_FLAGS.API_KEY_AUTH_THROTTLE && mode.variant
        ? { match: true, variantKey: mode.variant, segmentKeys: [], variantAttachment: null }
        : null,
  };
});

const {
  apiKeyAuthRefusal,
  authenticateRequestBearer,
  networkOf,
  recordApiKeyAuthFailure,
  requestApiKeyAuthRefusal,
} = await import('~/server/auth/api-key-auth-throttle');
const { apiKeyAuthFailureCounter, apiKeyAuthThrottleDecisionCounter } = await import(
  '~/server/prom/api-key-client-signals.metrics'
);

// Fixture limits that no default equals (defaults: 30, 100, 600s, 1800s), so a hardcoded constant
// cannot pass.
const IP_THRESHOLD = 3;
const NET_THRESHOLD = 7;
const WINDOW_SECONDS = 300;
const COOLDOWN_SECONDS = 900;

// Documentation-range addresses.
const CLIENT = '203.0.113.9';
const SAME_NET = '203.0.113.200';
const OTHER_NET = '198.51.100.41';
const V6_CLIENT = '2001:db8:1:a::1';
const V6_SAME_NET = '2001:db8:1:ffff::9';
const V6_OTHER_NET = '2001:db8:2::1';

/** A request from `address` as the edge attests it, carrying `headers` besides. */
const from = (address: string, headers: Record<string, string> = {}, url = '/api/v1/me') => ({
  url,
  headers: { 'cf-connecting-ip': address, 'cf-ray': 'test-ray', ...headers },
  socket: {},
});
const withKey = (address: string, key = 'a'.repeat(32)) =>
  from(address, { authorization: `Bearer ${key}` });

const fail = async (address: string, times = 1) => {
  for (let i = 0; i < times; i++) await recordApiKeyAuthFailure(from(address));
};
/** A fresh request each call: a decision is made once per request object. */
const refusal = (address: string) => apiKeyAuthRefusal(from(address));

const sum = async (
  counter: { get: () => Promise<{ values: { value: number; labels: object }[] }> },
  labels: object
) =>
  (await counter.get()).values
    .filter((v) =>
      Object.entries(labels).every(([k, l]) => (v.labels as Record<string, unknown>)[k] === l)
    )
    .reduce((total, v) => total + v.value, 0);
const throttleLogs = () =>
  loggingMock.logToAxiom.mock.calls
    .map((call: unknown[]) => call[0] as Record<string, unknown>)
    .filter((payload) => payload?.name === 'api-key-auth-throttle');

const NOW = Date.UTC(2026, 0, 5, 12, 0, 0);
let store: ReturnType<typeof installFakeCacheRedis>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.clearAllMocks();
  mode.variant = 'enforce';
  setEnv({
    API_KEY_AUTH_FAILURE_IP_THRESHOLD: IP_THRESHOLD,
    API_KEY_AUTH_FAILURE_NET_THRESHOLD: NET_THRESHOLD,
    API_KEY_AUTH_FAILURE_WINDOW_SECONDS: WINDOW_SECONDS,
    API_KEY_AUTH_FAILURE_COOLDOWN_SECONDS: COOLDOWN_SECONDS,
  });
  authEnv.internalToken = undefined;
  store = installFakeCacheRedis();
  dbMock.dbWrite.apiKey.findFirst.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('networkOf', () => {
  it.each([
    ['203.0.113.77', '203.0.113.0/24'],
    ['10.1.2.3', '10.1.2.0/24'],
    ['2001:db8:1:2::3', '2001:db8:1::/48'],
    ['2001:db8:abcd:12:34:56:78:9', '2001:db8:abcd::/48'],
    ['2001:db8::1', '2001:db8:0::/48'],
    ['::1', '0:0:0::/48'],
  ])('%s is in %s', (ip, net) => {
    expect(networkOf(ip)).toBe(net);
  });

  it('is null for something that is not an address', () => {
    expect(networkOf('unknown')).toBeNull();
  });
});

describe('enforce: counting and throttling per address', () => {
  it('allows a source under the threshold', async () => {
    await fail(CLIENT, IP_THRESHOLD - 1);
    expect(await refusal(CLIENT)).toBeNull();
  });

  it('throttles a source that reaches the threshold for the cooldown, then lets it go', async () => {
    await fail(CLIENT, IP_THRESHOLD);
    expect(await refusal(CLIENT)).toEqual({ bucket: 'ip', retryAfterSeconds: COOLDOWN_SECONDS });

    vi.setSystemTime(NOW + (COOLDOWN_SECONDS - 60) * 1000);
    expect(await refusal(CLIENT)).toEqual({ bucket: 'ip', retryAfterSeconds: 60 });

    vi.setSystemTime(NOW + COOLDOWN_SECONDS * 1000 + 1);
    expect(await refusal(CLIENT)).toBeNull();
    // Another address in the same network had nothing counted against it at the address level,
    // and the network is far below its own threshold.
    expect(await refusal(SAME_NET)).toBeNull();
  });

  it('counts within a fixed window: failures in an expired window do not add up', async () => {
    await fail(CLIENT, IP_THRESHOLD - 1);
    vi.setSystemTime(NOW + WINDOW_SECONDS * 1000 + 1);
    await fail(CLIENT, IP_THRESHOLD - 1);
    expect(await refusal(CLIENT)).toBeNull();
  });

  it('logs the crossing once per source per cooldown, with the source and never a key', async () => {
    await fail(CLIENT, IP_THRESHOLD + 2);
    const logs = throttleLogs();
    expect(logs).toEqual([
      {
        type: 'warning',
        name: 'api-key-auth-throttle',
        payload: {
          mode: 'enforce',
          bucket: 'ip',
          source: CLIENT,
          failures: IP_THRESHOLD,
          threshold: IP_THRESHOLD,
          windowSeconds: WINDOW_SECONDS,
          cooldownSeconds: COOLDOWN_SECONDS,
        },
      },
    ]);
  });
});

describe('the network bucket', () => {
  it('aggregates different IPv4 addresses in one /24', async () => {
    // Each address stays under its own threshold; the /24 reaches its threshold.
    for (let i = 1; i <= NET_THRESHOLD; i++) await fail(`203.0.113.${i}`);
    expect(await refusal(SAME_NET)).toEqual({ bucket: 'net', retryAfterSeconds: COOLDOWN_SECONDS });
    expect(await refusal(OTHER_NET)).toBeNull();
  });

  it('is not reached one short of its threshold', async () => {
    for (let i = 1; i < NET_THRESHOLD; i++) await fail(`203.0.113.${i}`);
    expect(await refusal(SAME_NET)).toBeNull();
  });

  it('aggregates different IPv6 addresses in one /48', async () => {
    for (let i = 1; i <= NET_THRESHOLD; i++) await fail(`2001:db8:1:${i.toString(16)}::1`);
    expect(await refusal(V6_SAME_NET)).toEqual({
      bucket: 'net',
      retryAfterSeconds: COOLDOWN_SECONDS,
    });
    expect(await refusal(V6_OTHER_NET)).toBeNull();
  });

  it('reports the address bucket when both the address and its network are throttled', async () => {
    await fail(V6_CLIENT, IP_THRESHOLD);
    for (let i = 1; i <= NET_THRESHOLD - IP_THRESHOLD; i++) await fail(`2001:db8:1:${i}::1`);
    expect(await refusal(V6_CLIENT)).toMatchObject({ bucket: 'ip' });
    expect(await refusal(V6_SAME_NET)).toMatchObject({ bucket: 'net' });
  });
});

describe('the client address', () => {
  it('an IPv4-mapped IPv6 address counts against the IPv4 address', async () => {
    await fail(`::ffff:${CLIENT}`, IP_THRESHOLD);
    expect(await refusal(CLIENT)).toMatchObject({ bucket: 'ip' });
  });

  it('a request without an edge-attested address is neither counted nor throttled', async () => {
    const unattested = {
      url: '/api/v1/me',
      headers: { 'cf-connecting-ip': CLIENT },
      socket: { remoteAddress: CLIENT },
    };
    for (let i = 0; i < IP_THRESHOLD + NET_THRESHOLD; i++)
      await recordApiKeyAuthFailure(unattested);
    expect(await refusal(CLIENT)).toBeNull();
    expect(await refusal(SAME_NET)).toBeNull();

    await fail(CLIENT, IP_THRESHOLD);
    expect(await apiKeyAuthRefusal({ ...unattested })).toBeNull();
  });
});

describe('modes', () => {
  it('off makes no Redis call, counts nothing and never refuses', async () => {
    mode.variant = null;
    redisMock.redis.get.mockClear();
    redisMock.redis.set.mockClear();
    redisMock.redis.multi.mockClear();
    const before = await sum(apiKeyAuthFailureCounter, {});
    await fail(CLIENT, IP_THRESHOLD + NET_THRESHOLD);
    store.plant(`caches:api-key-auth-cooldown:ip:${CLIENT}`, String(NOW + 60_000), 60);
    expect(await refusal(CLIENT)).toBeNull();
    expect(await requestApiKeyAuthRefusal(withKey(CLIENT))).toBeNull();
    expect(redisMock.redis.get).not.toHaveBeenCalled();
    expect(redisMock.redis.set).not.toHaveBeenCalled();
    expect(redisMock.redis.multi).not.toHaveBeenCalled();
    expect((await sum(apiKeyAuthFailureCounter, {})) - before).toBe(0);
  });

  it('an unknown variant is off', async () => {
    mode.variant = 'log';
    await fail(CLIENT, IP_THRESHOLD);
    mode.variant = 'enforce';
    expect(await refusal(CLIENT)).toBeNull();
  });

  it('shadow counts, logs and records what it would throttle, and never refuses', async () => {
    mode.variant = 'shadow';
    const failuresBefore = await sum(apiKeyAuthFailureCounter, { bucket: 'ip' });
    const shadowBefore = await sum(apiKeyAuthThrottleDecisionCounter, {
      mode: 'shadow',
      bucket: 'ip',
    });
    const enforceBefore = await sum(apiKeyAuthThrottleDecisionCounter, { mode: 'enforce' });

    await fail(CLIENT, IP_THRESHOLD);
    expect(await refusal(CLIENT)).toBeNull();
    expect(await requestApiKeyAuthRefusal(withKey(CLIENT))).toBeNull();

    expect((await sum(apiKeyAuthFailureCounter, { bucket: 'ip' })) - failuresBefore).toBe(
      IP_THRESHOLD
    );
    expect(
      (await sum(apiKeyAuthThrottleDecisionCounter, { mode: 'shadow', bucket: 'ip' })) -
        shadowBefore
    ).toBe(2);
    expect(
      (await sum(apiKeyAuthThrottleDecisionCounter, { mode: 'enforce' })) - enforceBefore
    ).toBe(0);
    expect(throttleLogs()).toHaveLength(1);
    expect(throttleLogs()[0]).toMatchObject({ payload: { mode: 'shadow', source: CLIENT } });

    // Switching to enforce acts on what shadow recorded.
    mode.variant = 'enforce';
    expect(await refusal(CLIENT)).toMatchObject({ bucket: 'ip' });
  });
});

describe('fail open', () => {
  it('a Redis failure reading the cooldown answers not throttled', async () => {
    await fail(CLIENT, IP_THRESHOLD);
    expect(await refusal(CLIENT)).not.toBeNull();
    redisMock.redis.get.mockImplementation(async () => {
      throw new Error('cluster down');
    });
    expect(await refusal(CLIENT)).toBeNull();
    expect(await requestApiKeyAuthRefusal(withKey(CLIENT))).toBeNull();
  });

  it('a Redis failure counting is swallowed and throttles nothing', async () => {
    redisMock.redis.multi.mockImplementation(() => {
      throw new Error('cluster down');
    });
    await expect(fail(CLIENT, IP_THRESHOLD)).resolves.toBeUndefined();
    store = installFakeCacheRedis();
    expect(await refusal(CLIENT)).toBeNull();
  });
});

describe('authenticateRequestBearer', () => {
  const KEY = 'b'.repeat(32);
  const liveRow = {
    id: 41,
    userId: KEY_HOLDER.id,
    tokenScope: 1,
    lastUsedAt: new Date(NOW),
    buzzLimit: null,
    clientId: null,
    type: 'User',
    expiresAt: null,
  };

  it('counts a key that matched no live key against its source', async () => {
    dbMock.dbWrite.apiKey.findFirst.mockResolvedValue(null);
    for (let i = 0; i < IP_THRESHOLD; i++)
      expect(await authenticateRequestBearer(withKey(CLIENT, KEY), KEY)).toBeNull();
    await vi.waitFor(async () => expect(await refusal(CLIENT)).toMatchObject({ bucket: 'ip' }));
  });

  it('does not count a key that matched a live key, a JWT, or a per-provider token', async () => {
    dbMock.dbWrite.apiKey.findFirst.mockResolvedValue(liveRow);
    for (let i = 0; i < IP_THRESHOLD; i++)
      await authenticateRequestBearer(withKey(CLIENT, KEY), KEY);
    dbMock.dbWrite.apiKey.findFirst.mockResolvedValue(null);
    for (const token of ['x.y.z', 'provider:secret'])
      for (let i = 0; i < IP_THRESHOLD; i++)
        await authenticateRequestBearer(withKey(CLIENT, token), token);
    await new Promise((r) => setImmediate(r));
    expect(await refusal(CLIENT)).toBeNull();
  });

  it('does not count a live key whose user could not be read', async () => {
    dbMock.dbWrite.apiKey.findFirst.mockResolvedValue({ ...liveRow, userId: KEY_HOLDER.id + 1 });
    for (let i = 0; i < IP_THRESHOLD; i++)
      expect(await authenticateRequestBearer(withKey(CLIENT, KEY), KEY)).toBeNull();
    await new Promise((r) => setImmediate(r));
    expect(await refusal(CLIENT)).toBeNull();
  });

  it('enforce: a VALID key from a throttled source gets no session and is not looked up', async () => {
    await fail(CLIENT, IP_THRESHOLD);
    dbMock.dbWrite.apiKey.findFirst.mockResolvedValue(liveRow);
    dbMock.dbWrite.apiKey.findFirst.mockClear();
    expect(await authenticateRequestBearer(withKey(CLIENT, KEY), KEY)).toBeNull();
    expect(dbMock.dbWrite.apiKey.findFirst).not.toHaveBeenCalled();

    // Control: the same key from a source that is not throttled authenticates.
    const session = await authenticateRequestBearer(withKey(OTHER_NET, KEY), KEY);
    expect(session?.user?.id).toBe(KEY_HOLDER.id);
    expect(dbMock.dbWrite.apiKey.findFirst).toHaveBeenCalledTimes(1);
  });

  it('shadow: a key from a throttled source is looked up as usual', async () => {
    mode.variant = 'shadow';
    await fail(CLIENT, IP_THRESHOLD);
    dbMock.dbWrite.apiKey.findFirst.mockResolvedValue(liveRow);
    dbMock.dbWrite.apiKey.findFirst.mockClear();
    const session = await authenticateRequestBearer(withKey(CLIENT, KEY), KEY);
    expect(session?.user?.id).toBe(KEY_HOLDER.id);
    expect(dbMock.dbWrite.apiKey.findFirst).toHaveBeenCalledTimes(1);
  });
});

describe('requests without an API key are never throttled', () => {
  beforeEach(async () => {
    await fail(CLIENT, IP_THRESHOLD);
    expect(await requestApiKeyAuthRefusal(withKey(CLIENT))).not.toBeNull();
  });

  it.each([
    ['no credential', {}],
    ['a session cookie', { cookie: '__Secure-civitai-token=abc' }],
    ['a hub access token (JWT)', { authorization: 'Bearer aaa.bbb.ccc' }],
  ])('%s', async (_name, headers) => {
    expect(await requestApiKeyAuthRefusal(from(CLIENT, headers))).toBeNull();
  });

  it('a key in ?token= is an API key too', async () => {
    expect(
      await requestApiKeyAuthRefusal(
        from(CLIENT, {}, `/api/download/models/1?token=${'c'.repeat(32)}`)
      )
    ).toMatchObject({ bucket: 'ip' });
  });
});

// A health probe, webhook, job or internal service caller authenticates with a configured token sent
// as a bearer (or `?token=`). When it shares an egress address with a client that keeps presenting
// dead API keys, the throttle must neither refuse it nor count it: its token is not an API key.
// Anything that is not EXACTLY one of those tokens still is, so the exemption cannot be reached by
// sending something close to one.
describe('configured probe, webhook, job and internal service tokens are not API keys', () => {
  // API-key shaped (no `:` or `.`), pairwise distinct, and distinct from every key used above.
  const PROBE = `probe7${'p'.repeat(34)}`;
  const WEBHOOK = `hook7${'w'.repeat(35)}`;
  const WEBHOOK_PREVIOUS = `prevhook7${'v'.repeat(31)}`;
  const SCOPED = `scoped7${'s'.repeat(33)}`;
  const JOB = `job7${'j'.repeat(36)}`;
  const INTERNAL = `internal7${'n'.repeat(31)}`;
  const TOKENS = [
    ['PROBE_TOKEN', PROBE],
    ['WEBHOOK_TOKEN', WEBHOOK],
    ['WEBHOOK_TOKEN_PREVIOUS', WEBHOOK_PREVIOUS],
    ['a scoped webhook token', SCOPED],
    ['JOB_TOKEN', JOB],
    ['AUTH_INTERNAL_TOKEN', INTERNAL],
  ] as const;
  /** Unsets or blanks one token, leaving the others configured. */
  const UNSETTERS = [
    ['PROBE_TOKEN', PROBE, (value?: string): void => setEnv({ PROBE_TOKEN: value })],
    ['JOB_TOKEN', JOB, (value?: string): void => setEnv({ JOB_TOKEN: value })],
    [
      'AUTH_INTERNAL_TOKEN',
      INTERNAL,
      (value?: string): void => void (authEnv.internalToken = value),
    ],
  ] as const;
  /** Values one edit away from `token`: a prefix, a suffix, one character longer, one changed. */
  const nearMisses = (token: string) => [
    token.slice(0, -1),
    token.slice(1),
    `${token}x`,
    `x${token}`,
    `${token.slice(0, 20)}${token[20] === 'Q' ? 'R' : 'Q'}${token.slice(21)}`,
  ];

  beforeEach(() => {
    setEnv({
      PROBE_TOKEN: PROBE,
      WEBHOOK_TOKEN: WEBHOOK,
      WEBHOOK_TOKEN_PREVIOUS: WEBHOOK_PREVIOUS,
      WEBHOOK_TOKEN_SCOPE_USER_LOOKUP: SCOPED,
      JOB_TOKEN: JOB,
    });
    authEnv.internalToken = INTERNAL;
  });

  it('every fixture token is distinct', () => {
    expect(new Set(TOKENS.map(([, token]) => token)).size).toBe(TOKENS.length);
  });

  describe('from a source in cooldown', () => {
    beforeEach(async () => {
      await fail(CLIENT, IP_THRESHOLD);
      // Positive control: the source IS throttled for an API key.
      expect(await requestApiKeyAuthRefusal(withKey(CLIENT))).toMatchObject({ bucket: 'ip' });
    });

    it.each(TOKENS)('%s as a Bearer is not refused', async (_name, token) => {
      expect(await requestApiKeyAuthRefusal(withKey(CLIENT, token))).toBeNull();
    });

    it('PROBE_TOKEN in ?token= is not refused', async () => {
      expect(await requestApiKeyAuthRefusal(from(CLIENT, {}, `/api/health?token=${PROBE}`))).toBe(
        null
      );
    });

    it('JOB_TOKEN in ?token= is not refused', async () => {
      expect(
        await requestApiKeyAuthRefusal(from(CLIENT, {}, `/api/internal/get-jobs?token=${JOB}`))
      ).toBeNull();
    });

    it.each(TOKENS)(
      'a value one edit away from %s is an API key: refused',
      async (_name, token) => {
        for (const value of nearMisses(token))
          expect(await requestApiKeyAuthRefusal(withKey(CLIENT, value)), value).toMatchObject({
            bucket: 'ip',
          });
      }
    );

    it.each(UNSETTERS)(
      'the %s value is an API key while that token is unset or blank',
      async (_name, token, unset) => {
        for (const blank of [undefined, '', '   ']) {
          unset(blank);
          expect(
            await requestApiKeyAuthRefusal(withKey(CLIENT, token)),
            String(blank)
          ).toMatchObject({ bucket: 'ip' });
        }
      }
    );
  });

  describe('counting', () => {
    beforeEach(() => {
      // Shadow counts every miss and never refuses, so a later request is still looked up after the
      // source crosses its threshold; enforce is restored to read the result.
      mode.variant = 'shadow';
      // Whatever is looked up matches no live key.
      dbMock.dbWrite.apiKey.findFirst.mockResolvedValue(null);
    });

    it.each(TOKENS)('%s is never counted as a failed key', async (_name, token) => {
      const before = await sum(apiKeyAuthFailureCounter, { bucket: 'ip' });
      for (let i = 0; i < IP_THRESHOLD; i++)
        expect(await authenticateRequestBearer(withKey(CLIENT, token), token)).toBeNull();
      await new Promise((r) => setImmediate(r));
      expect((await sum(apiKeyAuthFailureCounter, { bucket: 'ip' })) - before).toBe(0);
      mode.variant = 'enforce';
      expect(await refusal(CLIENT)).toBeNull();
    });

    it.each(UNSETTERS)(
      'the %s value is counted while that token is blank',
      async (_n, token, unset) => {
        unset('   ');
        const before = await sum(apiKeyAuthFailureCounter, { bucket: 'ip' });
        for (let i = 0; i < IP_THRESHOLD; i++)
          await authenticateRequestBearer(withKey(CLIENT, token), token);
        await vi.waitFor(async () =>
          expect((await sum(apiKeyAuthFailureCounter, { bucket: 'ip' })) - before).toBe(
            IP_THRESHOLD
          )
        );
      }
    );

    it.each(TOKENS)('a value one edit away from %s is counted', async (_name, token) => {
      const before = await sum(apiKeyAuthFailureCounter, { bucket: 'ip' });
      const values = nearMisses(token);
      for (const value of values) await authenticateRequestBearer(withKey(CLIENT, value), value);
      await vi.waitFor(async () =>
        expect((await sum(apiKeyAuthFailureCounter, { bucket: 'ip' })) - before).toBe(values.length)
      );
      mode.variant = 'enforce';
      expect(await refusal(CLIENT)).toMatchObject({ bucket: 'ip' });
    });
  });
});
