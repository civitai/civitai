import { createHash, createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { resetSharedMocks } from '~/__tests__/mocks';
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
  isAuthenticatedParityReplay,
  parityReplayVerdict,
  verifyParityReplay,
} = await import('~/server/auth/feed-go-parity-replay-auth');
const { feedGoParityReplayVerifyCounter } = await import(
  '~/server/prom/api-key-client-signals.metrics'
);
const {
  apiKeyAuthRefusal,
  authenticateRequestBearer,
  recordApiKeyAuthFailure,
  requestApiKeyAuthRefusal,
} = await import('~/server/auth/api-key-auth-throttle');
const { recordPersonalApiKeyAuthentication } = await import('~/server/auth/api-key-client-signals');
const { applySessionScope } = await import('~/server/auth/session-scope');

// 2026-01-05T12:00:00Z, and the v2 vector computed for it outside this code base (Python hmac/hashlib,
// the same as feed-go's replayMACToken): HMAC-SHA256('parity-replay-test-secret',
//   'feed-go-parity-replay:v2\n1767614400\nGET\nsite.example.test\n/api/v1/model-versions/6001?token=k\n'
//   + sha256('')), no Authorization line (the key is the `?token=` in the URL).
const NOW = Date.UTC(2026, 0, 5, 12, 0, 0);
const NOW_S = 1767614400;
const HOST = 'site.example.test';
const VECTOR_URL = '/api/v1/model-versions/6001?token=k';
const VECTOR_MAC = 'c60cd9a4dfcd131f7eb324e160962fe212ddffa2607d03eb738293f615972a86';

const CLIENT = '203.0.113.9';
const IP_THRESHOLD = 3;
const KEY = 'c'.repeat(32);
const OTHER_KEY = 'd'.repeat(32);
const URL = `/api/v1/model-versions/6001`;

/** The v2 proof feed-go sends, written here independently of the module under test. */
const proof = (
  seconds: number,
  method: string,
  url: string,
  authorization: string,
  secret = SECRET,
  host = HOST
) =>
  `v2.${seconds}.${createHmac('sha256', secret)
    .update(
      `feed-go-parity-replay:v2\n${seconds}\n${method}\n${host}\n${url}\n${createHash('sha256')
        .update(authorization)
        .digest('hex')}`
    )
    .digest('hex')}`;

type Kind = 'none' | 'signed' | 'marker-only' | 'forged' | 'reused-other-key' | 'stale';

/**
 * A key request from CLIENT; `replay` adds the marker and, unless 'marker-only', a proof: 'signed' a
 * good one; 'forged' under another secret; 'reused-other-key' a good proof made for ANOTHER key (one seen
 * on the wire, presented with this request's key); 'stale' a good one 6 s old.
 */
const keyRequest = (replay: Kind = 'none', url = URL, method = 'GET') => {
  const authorization = `Bearer ${KEY}`;
  const headers: Record<string, string> = {
    host: HOST,
    'cf-connecting-ip': CLIENT,
    'cf-ray': 'test-ray',
    authorization,
  };
  if (replay !== 'none') headers['x-feed-go-parity-replay'] = '1';
  const at = (p: string) => (headers[FEED_GO_PARITY_REPLAY_AUTH_HEADER] = p);
  if (replay === 'signed') at(proof(NOW_S, method, url, authorization));
  if (replay === 'forged') at(proof(NOW_S, method, url, authorization, 'not-the-secret'));
  if (replay === 'reused-other-key') at(proof(NOW_S, method, url, `Bearer ${OTHER_KEY}`));
  if (replay === 'stale') at(proof(NOW_S - 6, method, url, authorization));
  return { method, url, headers, socket: {} };
};
/** Every kind that must be bookkept as an ordinary request. */
const UNSIGNED: Kind[] = ['none', 'marker-only', 'forged', 'reused-other-key', 'stale'];

let store: ReturnType<typeof installFakeCacheRedis>;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.clearAllMocks();
  // The shared mocks reset once per FILE (src/__tests__/setup.ts), and clearAllMocks keeps an
  // implementation: without this, a key row one test declares (dbWrite.apiKey.findFirst's
  // mockResolvedValue) answers the next test's lookup, and a key no row matches resolves to a
  // session. mockReset on every shared node, then each node's registered default (findFirst: null).
  resetSharedMocks();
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
  const signedVector = (
    over: Partial<{
      method: string;
      url: string;
      proof: string;
      host: string;
      authorization: string;
    }> = {}
  ) => ({
    method: over.method ?? 'GET',
    url: over.url ?? VECTOR_URL,
    headers: {
      host: over.host ?? HOST,
      ...(over.authorization !== undefined ? { authorization: over.authorization } : {}),
      'x-feed-go-parity-replay': '1',
      [FEED_GO_PARITY_REPLAY_AUTH_HEADER]: over.proof ?? `v2.${NOW_S}.${VECTOR_MAC}`,
    },
  });

  it('accepts the literal vector, and only within 5 s', () => {
    expect(verifyParityReplay(signedVector(), SECRET, NOW)).toBe(true);
  });

  it.each([
    ['another id', { url: '/api/v1/model-versions/6002?token=k' }, 'bad_mac'],
    ['another query (another ?token=)', { url: '/api/v1/model-versions/6001?token=j' }, 'bad_mac'],
    ['another host', { host: 'other.example.test' }, 'bad_mac'],
    ['an Authorization line the proof was not made for', { authorization: 'Bearer k' }, 'bad_mac'],
    ['another method on the route', { method: 'POST' }, 'wrong_route'],
    ['another route', { url: '/api/v1/models/6001?token=k' }, 'wrong_route'],
    [
      'a deeper path under the route',
      { url: '/api/v1/model-versions/6001/gifts?token=k' },
      'wrong_route',
    ],
    ['a write route', { method: 'POST', url: '/api/v1/model-versions/bust-cache' }, 'wrong_route'],
    [
      'a MAC with one nibble changed',
      { proof: `v2.${NOW_S}.${VECTOR_MAC.replace(/^c/, 'd')}` },
      'bad_mac',
    ],
    ['another time under the same MAC', { proof: `v2.${NOW_S + 1}.${VECTOR_MAC}` }, 'bad_mac'],
    ['an uppercase MAC', { proof: `v2.${NOW_S}.${VECTOR_MAC.toUpperCase()}` }, 'malformed'],
    ['the old v1 format', { proof: `v1.${NOW_S}.${VECTOR_MAC}` }, 'malformed'],
    ['the raw secret as the proof', { proof: SECRET }, 'malformed'],
    ['an empty proof', { proof: '' }, 'malformed'],
  ])('refuses %s (%s)', (_, over, verdict) => {
    expect(verifyParityReplay(signedVector(over), SECRET, NOW)).toBe(false);
    expect(parityReplayVerdict(signedVector(over), SECRET, NOW)).toBe(verdict);
  });

  it('reads no request without the marker, and no proof without a key', () => {
    const { headers, ...rest } = signedVector();
    const { ['x-feed-go-parity-replay']: _marker, ...noMarker } = headers;
    expect(parityReplayVerdict({ ...rest, headers: noMarker }, SECRET, NOW)).toBeNull();
    const { [FEED_GO_PARITY_REPLAY_AUTH_HEADER]: _proof, ...noProof } = headers;
    expect(parityReplayVerdict({ ...rest, headers: noProof }, SECRET, NOW)).toBe('absent');
    expect(parityReplayVerdict(signedVector(), 'another-secret', NOW)).toBe('bad_mac');
    for (const secret of ['', '   ', undefined])
      expect(parityReplayVerdict(signedVector(), secret, NOW)).toBe('no_secret');
  });

  it('holds a signature for 5 s either side of its time, not 6', () => {
    for (const [offset, ok] of [
      [5, true],
      [-5, true],
      [6, false],
      [-6, false],
    ] as const)
      expect(verifyParityReplay(signedVector(), SECRET, NOW + offset * 1000), String(offset)).toBe(
        ok
      );
  });
});

describe('isAuthenticatedParityReplay (the key from the environment)', () => {
  it('is true for a signed replay only', () => {
    expect(isAuthenticatedParityReplay(keyRequest('signed'))).toBe(true);
    for (const kind of UNSIGNED)
      expect(isAuthenticatedParityReplay(keyRequest(kind)), kind).toBe(false);
    expect(isAuthenticatedParityReplay(null)).toBe(false);
  });

  // One verdict per request, whoever asks: the throttle gate, the bearer lookup and the client signals
  // each read it for the same request object, and the verdict counter rises once.
  it('decides and counts a request once, however many readers ask', async () => {
    const accepted = async () =>
      ((await feedGoParityReplayVerifyCounter.get()).values.find(
        (v) => v.labels.result === 'accepted'
      )?.value ?? 0) as number;
    const before = await accepted();
    dbMock.dbWrite.apiKey.findFirst.mockResolvedValue(liveRow(new Date(NOW)));
    const req = keyRequest('signed');
    expect(isAuthenticatedParityReplay(req)).toBe(true);
    expect(isAuthenticatedParityReplay(req)).toBe(true);
    expect(await requestApiKeyAuthRefusal(req)).toBeNull();
    expect((await authenticateRequestBearer(req, KEY))?.user?.id).toBe(KEY_HOLDER.id);
    recordPersonalApiKeyAuthentication(req, {
      user: { id: KEY_HOLDER.id },
      apiKeyType: 'User',
      subject: { type: 'apiKey', id: 77 },
      apiKeyId: 77,
    } as never);
    expect(await accepted()).toBe(before + 1);
    // Control: a second request object is a second verdict.
    isAuthenticatedParityReplay(keyRequest('signed'));
    expect(await accepted()).toBe(before + 2);
  });

  it('counts each verdict on a request carrying the marker, never one without', async () => {
    const count = async (result: string) =>
      ((await feedGoParityReplayVerifyCounter.get()).values.find((v) => v.labels.result === result)
        ?.value ?? 0) as number;
    const before = {
      accepted: await count('accepted'),
      bad_mac: await count('bad_mac'),
      stale: await count('stale'),
      wrong_route: await count('wrong_route'),
      absent: await count('absent'),
    };
    isAuthenticatedParityReplay(keyRequest('signed'));
    isAuthenticatedParityReplay(keyRequest('forged'));
    isAuthenticatedParityReplay(keyRequest('reused-other-key'));
    isAuthenticatedParityReplay(keyRequest('stale'));
    isAuthenticatedParityReplay(keyRequest('marker-only'));
    isAuthenticatedParityReplay(keyRequest('signed', '/api/v1/models/6001'));
    isAuthenticatedParityReplay(keyRequest('none'));
    expect(await count('accepted')).toBe(before.accepted + 1);
    expect(await count('bad_mac')).toBe(before.bad_mac + 2);
    expect(await count('stale')).toBe(before.stale + 1);
    expect(await count('absent')).toBe(before.absent + 1);
    expect(await count('wrong_route')).toBe(before.wrong_route + 1);
  });

  it('takes FEED_GO_PARITY_REPLAY_SECRET over AUTH_INTERNAL_TOKEN when set', () => {
    setEnv({ FEED_GO_PARITY_REPLAY_SECRET: 'dedicated-replay-secret' });
    onTestFinished(() => setEnv({ FEED_GO_PARITY_REPLAY_SECRET: undefined }));
    const req = keyRequest('none');
    req.headers['x-feed-go-parity-replay'] = '1';
    req.headers[FEED_GO_PARITY_REPLAY_AUTH_HEADER] = proof(
      NOW_S,
      'GET',
      URL,
      `Bearer ${KEY}`,
      'dedicated-replay-secret'
    );
    expect(isAuthenticatedParityReplay(req)).toBe(true);
    // The shared token no longer signs one.
    expect(isAuthenticatedParityReplay(keyRequest('signed'))).toBe(false);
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

  // Every request without a valid proof for THIS request is bookkept in full: no proof, the marker
  // alone, a forged proof, a proof made for another key, a stale one, and a valid proof presented on
  // another route or with another method (which the app ignores there).
  it.each([
    ['marker-only', 'marker-only', URL, 'GET'],
    ['forged', 'forged', URL, 'GET'],
    ['a proof made for another key', 'reused-other-key', URL, 'GET'],
    ['a stale proof', 'stale', URL, 'GET'],
    ['a valid proof on another route', 'signed', '/api/v1/models/6001', 'GET'],
    ['a valid proof with another method', 'signed', URL, 'POST'],
  ] as const)('is claimed and written for %s', async (_, kind, url, method) => {
    await authenticateRequestBearer(keyRequest(kind, url, method), KEY);
    expect(dbMock.dbWrite.apiKey.update).toHaveBeenCalledTimes(1);
    expect(lastUsedMarker()).toHaveLength(1);
  });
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
    for (const kind of ['reused-other-key', 'stale'] as const)
      expect(await requestApiKeyAuthRefusal(keyRequest(kind)), kind).toMatchObject({
        bucket: 'ip',
      });
    expect(
      await requestApiKeyAuthRefusal(keyRequest('signed', '/api/v1/models/6001'))
    ).toMatchObject({ bucket: 'ip' });
    expect(await requestApiKeyAuthRefusal(keyRequest('marker-only'))).toMatchObject({
      bucket: 'ip',
    });
    expect(await requestApiKeyAuthRefusal(keyRequest('signed'))).toBeNull();
  });

  // The audit's attack: a proof seen once, replayed with guessed keys. Each guess's Authorization value
  // is not the one the proof was made for, so each miss is counted and the source throttled.
  it('counts the misses of guessed keys presented under a proof made for another key', async () => {
    dbMock.dbWrite.apiKey.findFirst.mockResolvedValue(null);
    for (let i = 0; i < IP_THRESHOLD; i++)
      expect(await authenticateRequestBearer(keyRequest('reused-other-key'), KEY)).toBeNull();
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

  // Not skipped for a replay (audit round 2 on #12453): feed-go writes no scope-decision line of its own
  // (internal/auth/images.go), so the replay's is the sampled request's only one.
  it('is written for a signed replay, as for an ordinary or forged request', () => {
    applySessionScope(scoped('signed'), session, VAULT_READ);
    expect(decisionLogs()).toHaveLength(1);
    applySessionScope(scoped('forged'), session, VAULT_READ);
    expect(decisionLogs()).toHaveLength(2);
    applySessionScope(scoped('none'), session, VAULT_READ);
    expect(decisionLogs()).toHaveLength(3);
  });

  it('a signed replay is served as report mode serves it', () => {
    expect(applySessionScope(scoped('signed'), session, VAULT_READ)).toMatchObject({
      insufficient: false,
    });
  });
});
