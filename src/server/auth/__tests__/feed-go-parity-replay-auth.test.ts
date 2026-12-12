import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import type * as CivitaiRedis from '@civitai/redis';
import type * as FliptClient from '~/server/flipt/client';

/**
 * An AUTHENTICATED feed-go parity replay (feed-go-parity-replay-auth.ts) of an API-key request does
 * none of the per-key bookkeeping the Go service already did when it served the request: no
 * `lastUsedAt` claim or write, no failed-key throttle read, count or 429, no client signal. An ordinary
 * request, and one carrying only the plain marker or a forged, stale or misdirected proof, keeps all of
 * it. Real modules throughout; the boundaries are the fake cache store, the database mock and the flag.
 */

const mode = vi.hoisted(() => {
  // The key hash's salt and the service credential: the auth package reads both once, from the
  // process environment.
  process.env.NEXTAUTH_SECRET = 'parity-replay-test-salt';
  process.env.AUTH_INTERNAL_TOKEN = 'parity-replay-test-secret';
  return { variant: null as string | null };
});
const SECRET = 'parity-replay-test-secret';
const KEY_HOLDER = { id: 4200, username: 'replay-key-holder', bannedAt: null };
vi.mock('@civitai/redis', async (importOriginal) => ({
  ...(await importOriginal<typeof CivitaiRedis>()),
  createCacheRedis: () => ({
    packed: { get: async (key: string) => (key.endsWith(`:${KEY_HOLDER.id}`) ? KEY_HOLDER : null) },
  }),
}));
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
  FEED_GO_PARITY_REPLAY_AUTH_HEADER,
  REPLAY_AUTH_MAX_SKEW_SECONDS,
  isAuthenticatedParityReplay,
  verifyParityReplay,
} = await import('~/server/auth/feed-go-parity-replay-auth');
const {
  apiKeyAuthRefusal,
  authenticateRequestBearer,
  recordApiKeyAuthFailure,
  requestApiKeyAuthRefusal,
} = await import('~/server/auth/api-key-auth-throttle');
const { recordPersonalApiKeyAuthentication } = await import('~/server/auth/api-key-client-signals');
const { applySessionScope } = await import('~/server/auth/session-scope');

// 2026-01-05T12:00:00Z, and the vector computed for it outside this code base (Python hmac/hashlib):
// HMAC-SHA256('parity-replay-test-secret',
//   'feed-go-parity-replay:v1\n1767614400\nGET\n/api/v1/model-versions/6001?token=k').
const NOW = Date.UTC(2026, 0, 5, 12, 0, 0);
const NOW_S = 1767614400;
const VECTOR_URL = '/api/v1/model-versions/6001?token=k';
const VECTOR_MAC = 'c3f6966f4e5346761c47d585e90406efd9cd3c3cd50d1414a95d5d92c1b556fb';

const CLIENT = '203.0.113.9';
const IP_THRESHOLD = 3;
const KEY = 'c'.repeat(32);
const URL = `/api/v1/model-versions/6001`;

/** The proof feed-go sends, written here independently of the module under test. */
const proof = (seconds: number, method: string, url: string, secret = SECRET) =>
  `v1.${seconds}.${createHmac('sha256', secret)
    .update(`feed-go-parity-replay:v1\n${seconds}\n${method}\n${url}`)
    .digest('hex')}`;

/** A key request from CLIENT; `replay` adds the marker and, unless 'marker-only', a proof. */
const keyRequest = (
  replay: 'none' | 'signed' | 'marker-only' | 'forged' = 'none',
  url = URL,
  method = 'GET'
) => {
  const headers: Record<string, string> = {
    'cf-connecting-ip': CLIENT,
    'cf-ray': 'test-ray',
    authorization: `Bearer ${KEY}`,
  };
  if (replay !== 'none') headers['x-feed-go-parity-replay'] = '1';
  if (replay === 'signed') headers[FEED_GO_PARITY_REPLAY_AUTH_HEADER] = proof(NOW_S, method, url);
  if (replay === 'forged')
    headers[FEED_GO_PARITY_REPLAY_AUTH_HEADER] = proof(NOW_S, method, url, 'not-the-secret');
  return { method, url, headers, socket: {} };
};

let store: ReturnType<typeof installFakeCacheRedis>;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.clearAllMocks();
  mode.variant = 'enforce';
  setEnv({
    API_KEY_AUTH_FAILURE_IP_THRESHOLD: IP_THRESHOLD,
    API_KEY_AUTH_FAILURE_NET_THRESHOLD: 50,
    API_KEY_AUTH_FAILURE_WINDOW_SECONDS: 300,
    API_KEY_AUTH_FAILURE_COOLDOWN_SECONDS: 900,
    API_KEY_CLIENT_ACCOUNTS_THRESHOLD: 2,
  });
  store = installFakeCacheRedis();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('verifyParityReplay', () => {
  const signedVector = (over: Partial<{ method: string; url: string; proof: string }> = {}) => ({
    method: over.method ?? 'GET',
    url: over.url ?? VECTOR_URL,
    headers: {
      'x-feed-go-parity-replay': '1',
      [FEED_GO_PARITY_REPLAY_AUTH_HEADER]: over.proof ?? `v1.${NOW_S}.${VECTOR_MAC}`,
    },
  });

  it('accepts the literal vector', () => {
    expect(verifyParityReplay(signedVector(), SECRET, NOW)).toBe(true);
    expect(REPLAY_AUTH_MAX_SKEW_SECONDS).toBe(60);
  });

  it.each([
    ['another URL', { url: '/api/v1/model-versions/6002?token=k' }],
    ['another query', { url: '/api/v1/model-versions/6001?token=j' }],
    ['another method', { method: 'POST' }],
    ['a MAC with one nibble changed', { proof: `v1.${NOW_S}.${VECTOR_MAC.replace(/^c/, 'd')}` }],
    ['an uppercase MAC', { proof: `v1.${NOW_S}.${VECTOR_MAC.toUpperCase()}` }],
    ['another version', { proof: `v2.${NOW_S}.${VECTOR_MAC}` }],
    ['another time under the same MAC', { proof: `v1.${NOW_S + 1}.${VECTOR_MAC}` }],
    ['the raw secret as the proof', { proof: SECRET }],
    ['an empty proof', { proof: '' }],
  ])('refuses %s', (_, over) => {
    expect(verifyParityReplay(signedVector(over), SECRET, NOW)).toBe(false);
  });

  it('refuses the proof without the plain marker, and with another secret or none', () => {
    const { headers, ...rest } = signedVector();
    const { ['x-feed-go-parity-replay']: _marker, ...noMarker } = headers;
    expect(verifyParityReplay({ ...rest, headers: noMarker }, SECRET, NOW)).toBe(false);
    expect(verifyParityReplay(signedVector(), 'another-secret', NOW)).toBe(false);
    expect(verifyParityReplay(signedVector(), '', NOW)).toBe(false);
    expect(verifyParityReplay(signedVector(), '   ', NOW)).toBe(false);
    expect(verifyParityReplay(signedVector(), undefined, NOW)).toBe(false);
  });

  it('holds a signature for 60 s either side of its time, not 61', () => {
    for (const [offset, ok] of [
      [60, true],
      [-60, true],
      [61, false],
      [-61, false],
    ] as const)
      expect(verifyParityReplay(signedVector(), SECRET, NOW + offset * 1000), String(offset)).toBe(
        ok
      );
  });
});

describe('isAuthenticatedParityReplay (AUTH_INTERNAL_TOKEN from the environment)', () => {
  it('is true for a signed replay only', () => {
    expect(isAuthenticatedParityReplay(keyRequest('signed'))).toBe(true);
    expect(isAuthenticatedParityReplay(keyRequest('none'))).toBe(false);
    expect(isAuthenticatedParityReplay(keyRequest('marker-only'))).toBe(false);
    expect(isAuthenticatedParityReplay(keyRequest('forged'))).toBe(false);
    expect(isAuthenticatedParityReplay(null)).toBe(false);
  });
});

const liveRow = (lastUsedAt: Date) => ({
  id: 77,
  userId: KEY_HOLDER.id,
  tokenScope: 1,
  lastUsedAt,
  buzzLimit: null,
  clientId: null,
  type: 'User',
  expiresAt: null,
});
const lastUsedMarker = () => [...store.keys()].filter((k) => k.includes('api-key-last-used'));

describe("an API key's lastUsedAt", () => {
  // Last used two hours ago: an ordinary request is due the hourly write.
  beforeEach(() => {
    mode.variant = null;
    dbMock.dbWrite.apiKey.findFirst.mockResolvedValue(liveRow(new Date(NOW - 2 * 3600_000)));
    dbMock.dbWrite.apiKey.update.mockResolvedValue({} as never);
  });

  it('is claimed and written for an ordinary request (control)', async () => {
    const session = await authenticateRequestBearer(keyRequest('none'), KEY);
    expect(session?.user?.id).toBe(KEY_HOLDER.id);
    expect(dbMock.dbWrite.apiKey.update).toHaveBeenCalledTimes(1);
    expect(lastUsedMarker()).toHaveLength(1);
  });

  it('is neither claimed nor written for a signed replay, which still resolves the key', async () => {
    const session = await authenticateRequestBearer(keyRequest('signed'), KEY);
    expect(session?.user?.id).toBe(KEY_HOLDER.id);
    expect(dbMock.dbWrite.apiKey.update).not.toHaveBeenCalled();
    expect(lastUsedMarker()).toEqual([]);
  });

  it.each(['marker-only', 'forged'] as const)(
    'is claimed and written for a %s replay (no suppression without the proof)',
    async (kind) => {
      await authenticateRequestBearer(keyRequest(kind), KEY);
      expect(dbMock.dbWrite.apiKey.update).toHaveBeenCalledTimes(1);
      expect(lastUsedMarker()).toHaveLength(1);
    }
  );
});

describe('the failed-key throttle', () => {
  const fail = async (times: number) => {
    for (let i = 0; i < times; i++)
      await recordApiKeyAuthFailure({
        url: URL,
        headers: { 'cf-connecting-ip': CLIENT, 'cf-ray': 'test-ray' },
        socket: {},
      });
  };

  it('refuses an ordinary request from a throttled source, never a signed replay', async () => {
    await fail(IP_THRESHOLD);
    // Positive control: the source IS throttled (the edge-attested address, cf-ray present).
    expect(
      await apiKeyAuthRefusal({
        url: URL,
        headers: { 'cf-connecting-ip': CLIENT, 'cf-ray': 'test-ray' },
        socket: {},
      })
    ).toMatchObject({ bucket: 'ip' });
    dbMock.dbWrite.apiKey.findFirst.mockResolvedValue(liveRow(new Date(NOW)));
    expect(await authenticateRequestBearer(keyRequest('none'), KEY)).toBeNull();
    expect(await authenticateRequestBearer(keyRequest('forged'), KEY)).toBeNull();
    const session = await authenticateRequestBearer(keyRequest('signed'), KEY);
    expect(session?.user?.id).toBe(KEY_HOLDER.id);
  });

  // The wrappers' own gate (withApiMetrics -> refuseThrottledApiKeyRequest -> requestApiKeyAuthRefusal):
  // it answers the 429 before any lookup, so it reads decide directly.
  it("the wrappers' 429 gate refuses an ordinary or forged request, never a signed replay", async () => {
    await fail(IP_THRESHOLD);
    expect(await requestApiKeyAuthRefusal(keyRequest('none'))).toMatchObject({ bucket: 'ip' });
    expect(await requestApiKeyAuthRefusal(keyRequest('forged'))).toMatchObject({ bucket: 'ip' });
    expect(await requestApiKeyAuthRefusal(keyRequest('marker-only'))).toMatchObject({
      bucket: 'ip',
    });
    expect(await requestApiKeyAuthRefusal(keyRequest('signed'))).toBeNull();
  });

  it('counts an ordinary key miss against the source, never a signed replay', async () => {
    dbMock.dbWrite.apiKey.findFirst.mockResolvedValue(null);
    for (let i = 0; i < IP_THRESHOLD; i++)
      expect(await authenticateRequestBearer(keyRequest('signed'), KEY)).toBeNull();
    await new Promise((r) => setImmediate(r));
    expect(
      await apiKeyAuthRefusal({
        url: URL,
        headers: { 'cf-connecting-ip': CLIENT, 'cf-ray': 'test-ray' },
        socket: {},
      })
    ).toBeNull();
    // Control: the same misses unsigned reach the threshold.
    for (let i = 0; i < IP_THRESHOLD; i++) await authenticateRequestBearer(keyRequest('none'), KEY);
    await vi.waitFor(async () =>
      expect(
        await apiKeyAuthRefusal({
          url: URL,
          headers: { 'cf-connecting-ip': CLIENT, 'cf-ray': 'test-ray' },
          socket: {},
        })
      ).toMatchObject({ bucket: 'ip' })
    );
  });
});

describe('the API-key client signals', () => {
  const session = {
    user: { id: KEY_HOLDER.id },
    apiKeyType: 'User',
    subject: { type: 'apiKey', id: 77 },
    apiKeyId: 77,
  } as never;
  const settle = () => new Promise((r) => setImmediate(r));

  it('are recorded for an ordinary request (control), never for a signed replay', async () => {
    recordPersonalApiKeyAuthentication(keyRequest('signed'), session);
    await settle();
    expect(redisMock.redis.multi).not.toHaveBeenCalled();
    recordPersonalApiKeyAuthentication(keyRequest('forged'), session);
    await settle();
    expect(redisMock.redis.multi).toHaveBeenCalled();
  });
});

describe('the REST scope decision log', () => {
  // A ModelsRead key on a route needing VaultRead, under REST_SCOPE_ENFORCE=report: the decision is
  // logged (and served). The credential as getServerAuthSession records it on the request.
  const scoped = (kind: 'signed' | 'forged' | 'none') => ({
    ...keyRequest(kind),
    query: {},
    context: {
      tokenScope: TokenScope.ModelsRead,
      apiKeyId: 77,
      apiKeyType: 'User',
      subject: { type: 'apiKey', id: 77 },
    } as Record<string, unknown>,
  });
  const session = { user: { id: KEY_HOLDER.id, isModerator: false } } as never;
  // A SessionScope (a route's required scope), which the key's ModelsRead does not hold.
  const VAULT_READ = { scope: TokenScope.VaultRead };
  const decisionLogs = () =>
    loggingMock.logToAxiom.mock.calls.filter(
      ([entry]: unknown[]) => (entry as { name?: string })?.name === 'rest-scope-decision'
    );

  beforeEach(() => setEnv({ REST_SCOPE_ENFORCE: 'report' }));

  it('is written for an ordinary or forged request (control), never for a signed replay', () => {
    applySessionScope(scoped('signed'), session, VAULT_READ);
    expect(decisionLogs()).toHaveLength(0);
    applySessionScope(scoped('forged'), session, VAULT_READ);
    expect(decisionLogs()).toHaveLength(1);
    applySessionScope(scoped('none'), session, VAULT_READ);
    expect(decisionLogs()).toHaveLength(2);
  });

  it('a signed replay is still served as report mode serves it (only the log is skipped)', () => {
    expect(applySessionScope(scoped('signed'), session, VAULT_READ)).toMatchObject({
      insufficient: false,
    });
  });
});
