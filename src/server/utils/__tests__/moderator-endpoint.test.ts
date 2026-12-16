import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as z from 'zod';
import type * as CivitaiAuth from '@civitai/auth';
import { dbMock, redisMock } from '~/__tests__/mocks';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { REDIS_SYS_KEYS } from '~/server/redis/client';
import { TokenScope } from '~/shared/constants/token-scope.constants';

// Minimal NextApiRequest/Response stand-in (avoids a node-mocks-http dependency).
function createMocks({
  method = 'POST',
  headers = {},
  body = {},
  query = {},
}: {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  query?: Record<string, string>;
}) {
  const req = { method, headers, body, query } as unknown as Record<string, unknown>;
  let statusCode = 200;
  let payload: unknown = undefined;
  const responseHeaders: Record<string, string> = {};
  const res = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(body: unknown) {
      payload = body;
      return res;
    },
    setHeader(key: string, value: string) {
      responseHeaders[key] = value;
    },
    end() {
      return res;
    },
    _getStatusCode: () => statusCode,
    _getJSONData: () => payload,
    _getHeaders: () => responseHeaders,
  };
  return { req, res };
}

const {
  mockGetSession,
  mockServerSession,
  mockAudit,
  mockBearerUser,
  trackerSessions,
  hubKey,
  hubKeysUnreachable,
} = await vi.hoisted(async () => {
  const { generateKeyPairSync } = await import('node:crypto');
  return {
    mockGetSession: vi.fn(),
    mockServerSession: vi.fn(),
    mockAudit: vi.fn(),
    mockBearerUser: vi.fn(),
    trackerSessions: [] as unknown[],
    // While set, verifying a token throws, as it does when the hub's keys cannot be fetched.
    hubKeysUnreachable: { value: false },
    // Signs the exchanged tokens below; the real verifier checks them with its public half.
    hubKey: generateKeyPairSync('ec', {
      namedCurve: 'P-256',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    }),
  };
});

// `sysRedis` comes from the canonical redis mock, registered globally in
// src/__tests__/setup.ts — see docs/testing/shared-module-mocks.md. Only the two commands this
// endpoint uses are stubbed, in `beforeEach`; `REDIS_SYS_KEYS` stays the REAL table, so the
// rate-limit key this test exercises is the one production builds, and it cannot go stale.
const mockMultiIncr = { value: 1 };
// The chain is captured because the reply alone proves nothing: `exec` returns a number this file
// chose, so a 429 test asserts on its own fixture. What the endpoint actually decides is the KEY and
// the TTL it passes to `set`, and those are only visible here.
let lastMulti: { set: ReturnType<typeof vi.fn>; incr: ReturnType<typeof vi.fn> };
const multiFactory = () => {
  lastMulti = {
    set: vi.fn().mockReturnThis(),
    incr: vi.fn().mockReturnThis(),
  };
  return {
    ...lastMulti,
    exec: vi.fn().mockImplementation(async () => ['OK', mockMultiIncr.value]),
  };
};

vi.mock('~/server/auth/bearer-token', () => ({
  getSessionFromBearerToken: mockGetSession,
  getBearerTokenUser: mockBearerUser,
}));
vi.mock('~/server/auth/get-server-auth-session', () => ({
  getServerAuthSession: mockServerSession,
}));
vi.mock('~/server/clickhouse/client', () => ({
  Tracker: class {
    retoolAudit = mockAudit;
    constructor(_req: unknown, _res: unknown, session?: unknown) {
      trackerSessions.push(session);
    }
  },
}));
// The real access-token verifier, reading the test hub's key instead of fetching the hub's JWKS.
vi.mock('@civitai/auth', async (orig) => {
  const actual = await orig<typeof CivitaiAuth>();
  return {
    ...actual,
    createAccessTokenJwtVerifier: (
      cfg: Parameters<typeof actual.createAccessTokenJwtVerifier>[0]
    ) => {
      const verify = actual.createAccessTokenJwtVerifier({
        ...cfg,
        jwksUri: undefined,
        publicKeyPem: hubKey.publicKey,
      });
      return ((...args: Parameters<typeof verify>) => {
        if (hubKeysUnreachable.value) return Promise.reject(new Error('JWKS fetch failed'));
        return verify(...args);
      }) as typeof verify;
    },
  };
});
vi.mock('@civitai/next-axiom', () => ({ withAxiom: (fn: unknown) => fn }));
// Short-circuits the endpoint-helpers import chain so this unit test does not pull the full
// Prisma + axiom + auth tree.
vi.mock('~/server/utils/endpoint-helpers', () => ({
  handleEndpointError: (
    res: { status: (n: number) => { json: (b: unknown) => unknown } },
    e: unknown
  ) =>
    res.status(500).json({ error: 'An unexpected error occurred', message: (e as Error).message }),
}));

import {
  defineModeratorEndpoint,
  defineModeratorStreamEndpoint,
  moderatorBoolean,
} from '~/server/utils/moderator-endpoint';

const MOD = { id: 7, isModerator: true, permissions: [] as string[], bannedAt: null };

function build(handlerSpy = vi.fn().mockResolvedValue({ ok: true }), privileged?: string) {
  return {
    handler: defineModeratorEndpoint('test.ping', {
      summary: 'Ping.',
      privileged,
      input: z.object({ value: z.coerce.number().int() }),
      rateLimit: { max: 5, windowSeconds: 60 },
      async handler(input, ctx) {
        return handlerSpy(input, ctx);
      },
    }),
    handlerSpy,
  };
}

const signedOut = () => mockServerSession.mockResolvedValue(null);
const signedInAs = (user: Partial<typeof MOD>) =>
  mockServerSession.mockResolvedValue({ user: { ...MOD, ...user } });

beforeEach(() => {
  vi.clearAllMocks();
  mockMultiIncr.value = 1;
  redisMock.sysRedis.multi.mockImplementation(multiFactory);
  redisMock.sysRedis.ttl.mockResolvedValue(60);
  signedInAs({});
});

describe('defineModeratorEndpoint', () => {
  it('returns 405 for non-POST methods', async () => {
    const { handler } = build();
    const { req, res } = createMocks({ method: 'GET' });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(405);
    expect(res._getHeaders().Allow).toBe('POST'); // POST is the default
  });

  it('serves a GET endpoint and refuses POST to it', async () => {
    const handler = defineModeratorEndpoint('test.read', {
      method: 'GET',
      summary: 'Read.',
      async handler() {
        return { ok: true };
      },
    });
    const get = createMocks({ method: 'GET' });
    await handler(get.req as never, get.res as never);
    expect(get.res._getStatusCode()).toBe(200);

    const post = createMocks({});
    await handler(post.req as never, post.res as never);
    expect(post.res._getStatusCode()).toBe(405);
    expect(post.res._getHeaders().Allow).toBe('GET');
  });

  it('returns 401 when there is no session and no credentials', async () => {
    signedOut();
    const { handler } = build();
    const { req, res } = createMocks({ body: { value: 1 } });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(401);
  });

  it('returns 401 when a bearer token does not resolve to a session', async () => {
    mockGetSession.mockResolvedValue(null);
    const { handler } = build();
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer nope' },
      body: { value: 1 },
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(401);
    // A bad key is a refusal, not an invitation to try the cookie instead.
    expect(mockServerSession).not.toHaveBeenCalled();
  });

  it('accepts a moderator session cookie', async () => {
    const { handler, handlerSpy } = build();
    const { req, res } = createMocks({ body: { value: 3 } });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    expect(handlerSpy.mock.calls[0][0]).toEqual({ value: 3 });
    expect(handlerSpy.mock.calls[0][1].actor.id).toBe(7);
  });

  it('accepts a moderator API key', async () => {
    mockGetSession.mockResolvedValue({
      user: { ...MOD, id: 9 },
      apiKeyId: 1,
      apiKeyType: 'User',
      subject: { type: 'apiKey', id: 1 },
      tokenScope: TokenScope.Full,
    });
    const { handler, handlerSpy } = build();
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer good' },
      body: { value: 1 },
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    expect(handlerSpy.mock.calls[0][1].actor.id).toBe(9);
  });

  // Moderator A impersonating moderator B: the session's user is B, a moderator. It must not act as one.
  it('refuses a moderator session that is an impersonation, writing nothing; the same moderator signed in directly is served', async () => {
    mockServerSession.mockResolvedValue({ user: { ...MOD }, impersonatedBy: 5 });
    const { handler, handlerSpy } = build();
    const refused = createMocks({ body: { value: 1 } });
    await handler(refused.req as never, refused.res as never);
    expect(refused.res._getStatusCode()).toBe(403);
    expect(refused.res._getJSONData()).toEqual({
      error: "This action isn't available while impersonating.",
    });
    expect(handlerSpy).not.toHaveBeenCalled();

    signedInAs({});
    const direct = createMocks({ body: { value: 1 } });
    await handler(direct.req as never, direct.res as never);
    expect(direct.res._getStatusCode()).toBe(200);
    expect(handlerSpy).toHaveBeenCalledTimes(1);
  });

  it('refuses an impersonated moderator session on a stream endpoint too', async () => {
    mockServerSession.mockResolvedValue({ user: { ...MOD }, impersonatedBy: 5 });
    const streamHandler = vi.fn();
    const handler = defineModeratorStreamEndpoint('test.stream', { handler: streamHandler });
    const { req, res } = createMocks({ method: 'POST' });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(403);
    expect(streamHandler).not.toHaveBeenCalled();
  });

  it('returns 403 when the user is not a moderator', async () => {
    signedInAs({ isModerator: false });
    const { handler } = build();
    const { req, res } = createMocks({ body: { value: 1 } });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(403);
  });

  it('returns 403 when the moderator is banned', async () => {
    signedInAs({ bannedAt: new Date() as never });
    const { handler } = build();
    const { req, res } = createMocks({ body: { value: 1 } });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(403);
  });

  it('returns 400 with field issues when the payload fails the schema', async () => {
    const { handler } = build();
    const { req, res } = createMocks({ body: { value: 'not-a-number' } });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(400);
    expect((res._getJSONData() as { issues: unknown[] }).issues.length).toBeGreaterThan(0);
  });

  it('rejects a privileged action when the actor lacks the permission', async () => {
    const { handler, handlerSpy } = build(vi.fn(), 'testPermission');
    const { req, res } = createMocks({ body: { value: 1 } });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(403);
    expect(handlerSpy).not.toHaveBeenCalled();
  });

  it('rejects a privileged action when the actor has no permissions array', async () => {
    signedInAs({ permissions: undefined as never });
    const { handler } = build(vi.fn(), 'testPermission');
    const { req, res } = createMocks({ body: { value: 1 } });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(403);
  });

  it('allows a privileged action when the actor holds the permission, and audits it', async () => {
    signedInAs({ permissions: ['testPermission'] });
    const { handler } = build(vi.fn().mockResolvedValue({ ok: true }), 'testPermission');
    const { req, res } = createMocks({ body: { value: 1 } });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'test.ping', privileged: true, outcome: 'ok' })
    );
  });

  it('returns 429 when the per-actor rate limit is exceeded', async () => {
    mockMultiIncr.value = 6; // limit is 5
    const { handler, handlerSpy } = build();
    const { req, res } = createMocks({ body: { value: 1 } });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(429);
    expect(res._getHeaders()['Retry-After']).toBe('60');
    expect(handlerSpy).not.toHaveBeenCalled();
  });

  // 🔴 These five exist because the suite passed green against five mutations of the builder: a
  // rate-limit key with the actor dropped, a `set` with no NX/EX, `privileged` hardcoded true, a
  // handler invoked twice, and reversed body/query precedence.
  it('keys the rate limit per endpoint AND per actor, with the TTL in the same command', async () => {
    const { handler } = build();
    const { req, res } = createMocks({ body: { value: 1 } });
    await handler(req as never, res as never);
    expect(lastMulti.set).toHaveBeenCalledWith(
      `${REDIS_SYS_KEYS.RETOOL_ENDPOINT.RATE_LIMIT}:test.ping:7`,
      '0',
      // NX so an in-flight window is not reset to 0 on every call; EX so a crash between SET and
      // INCR cannot strand a TTL-less counter and lock the actor out permanently.
      { NX: true, EX: 60 }
    );
  });

  it('gives two actors two counters — a shared key would lock out every other moderator', async () => {
    const { handler } = build();
    await handler(...(Object.values(createMocks({ body: { value: 1 } })) as [never, never]));
    const firstKey = lastMulti.set.mock.calls[0][0];

    signedInAs({ id: 99 });
    await handler(...(Object.values(createMocks({ body: { value: 1 } })) as [never, never]));
    const secondKey = lastMulti.set.mock.calls[0][0];

    expect(firstKey).not.toBe(secondKey);
    expect(secondKey).toContain(':99');
  });

  it('runs the handler and writes the audit row exactly once', async () => {
    const { handler, handlerSpy } = build();
    const { req, res } = createMocks({ body: { value: 1 } });
    await handler(req as never, res as never);
    // A doubled call here is a doubled MODERATION EFFECT — a second strike, a second grant — and a
    // second audit row saying so.
    expect(handlerSpy).toHaveBeenCalledTimes(1);
    expect(mockAudit).toHaveBeenCalledTimes(1);
  });

  it('reports a non-privileged action as non-privileged on the audit row', async () => {
    const { handler } = build();
    const { req, res } = createMocks({ body: { value: 1 } });
    await handler(req as never, res as never);
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ privileged: false }));
  });

  it('lets the query string win over a disagreeing body', async () => {
    const { handler, handlerSpy } = build();
    const { req, res } = createMocks({ body: { value: 1 }, query: { value: '2' } });
    await handler(req as never, res as never);
    expect(handlerSpy).toHaveBeenCalledWith({ value: 2 }, expect.anything());
  });

  it('splits `affected` out of the response and onto the audit row', async () => {
    const { handler } = build(vi.fn().mockResolvedValue({ id: 1, affected: { userIds: [2] } }));
    const { req, res } = createMocks({ body: { value: 1 } });
    await handler(req as never, res as never);
    expect(res._getJSONData()).toEqual({ id: 1 });
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ affected: { userIds: [2] } }));
  });

  it('emits an error audit row when the handler throws', async () => {
    const { handler } = build(vi.fn().mockRejectedValue(new Error('boom')));
    const { req, res } = createMocks({ body: { value: 1 } });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(500);
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'error', errorMsg: 'boom' })
    );
  });
});

describe('moderatorBoolean', () => {
  // It is bound to `isModerator` on user/toggle-moderator, so the failure this prevents is a request
  // saying "false" granting the role. `z.coerce.boolean()` is JS `Boolean()`, under which every
  // non-empty string — "false" included — is true.
  it.each([
    ['false', false],
    ['0', false],
    [0, false],
    ['true', true],
    ['1', true],
    [1, true],
    [true, true],
    [false, false],
  ])('reads %o as %o', (input, expected) => {
    expect(moderatorBoolean.parse(input)).toBe(expected);
  });

  it.each(['yes', 'no', '', 'TRUE', 2, null])('refuses %o rather than guessing', (input) => {
    expect(moderatorBoolean.safeParse(input).success).toBe(false);
  });
});

describe('the shared Civitai Moderation account', () => {
  it('is refused as an actor even though it is a moderator', async () => {
    setEnv({ CIVITAI_MODERATION_USER_ID: 900 });
    const { handler, handlerSpy } = build();
    signedInAs({ id: 900 });
    const { req, res } = createMocks({ body: { value: 1 } });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(403);
    expect(handlerSpy).not.toHaveBeenCalled();

    signedInAs({ id: 901 });
    const second = createMocks({ body: { value: 1 } });
    await handler(second.req as never, second.res as never);
    expect(second.res._getStatusCode()).toBe(200);
  });
});

// An endpoint that opts into exchanged tokens, as image.setNsfwLevel does, driven with tokens signed by
// the test hub key and checked by the real verifier. Each refusal starts from the request "writes as the
// moderator" proves is accepted and changes ONE thing.
describe('defineModeratorEndpoint with exchange', () => {
  const ISSUER = 'https://auth.civitai.com';
  // NEXTAUTH_URL in the test env is http://localhost:3000.
  const AUDIENCE = 'http://localhost:3000/api/mod/image/set-nsfw-level';
  const MOD_ID = 7;
  const claimed = new Map<string, unknown>();
  const jtiKeys = () => [...claimed.keys()].filter((k) => k.includes('exchange-jti'));
  const write = vi.fn();
  const exchangeEndpoint = defineModeratorEndpoint('test.rate', {
    summary: 'Rate.',
    input: z.object({ items: z.array(z.object({ imageId: z.number() })).min(1) }),
    rateLimit: { max: 30, windowSeconds: 60 },
    exchange: {
      path: '/api/mod/image/set-nsfw-level',
      clientId: 'knights',
      actsOnlyOn: (input, imageId) =>
        input.items.length === 1 && input.items[0].imageId === imageId,
    },
    async handler(input, ctx) {
      write(input, ctx.actor.id);
      return { count: input.items.length };
    },
  });

  let jtiSeq = 0;
  async function exchanged(
    over: Record<string, unknown> = {},
    header: Record<string, unknown> = {}
  ) {
    const { SignJWT, importPKCS8 } = await import('jose');
    const now = Math.floor(Date.now() / 1000);
    const claims: Record<string, unknown> = {
      iss: ISSUER,
      aud: AUDIENCE,
      sub: String(MOD_ID),
      client_id: 'knights',
      scope: 'ModerationImageRating',
      jti: `x-${++jtiSeq}`,
      iat: now,
      exp: now + 60,
      image_id: 101,
      ...over,
    };
    for (const [k, v] of Object.entries(claims)) if (v === undefined) delete claims[k];
    return new SignJWT(claims)
      .setProtectedHeader({ alg: 'ES256', typ: 'at+jwt', kid: 'k', ...header })
      .sign(await importPKCS8(hubKey.privateKey, 'ES256'));
  }

  async function call(
    token: string,
    body: unknown = { items: [{ imageId: 101 }] },
    handler: (req: never, res: never) => unknown = exchangeEndpoint as never
  ) {
    const { req, res } = createMocks({ headers: { authorization: `Bearer ${token}` }, body });
    await handler(req as never, res as never);
    return { status: res._getStatusCode(), body: res._getJSONData() };
  }

  beforeEach(() => {
    claimed.clear();
    trackerSessions.length = 0;
    mockServerSession.mockResolvedValue(null);
    mockGetSession.mockResolvedValue(null);
    mockBearerUser.mockResolvedValue({ ...MOD });
    dbMock.dbWrite.user.findUnique.mockResolvedValue({
      isModerator: true,
      bannedAt: null,
      deletedAt: null,
    });
    // The jti claim, answered like Redis's SET NX.
    redisMock.sysRedis.set.mockImplementation(
      async (key: string, value: unknown, opts?: { NX?: boolean; EX?: number }) => {
        if (opts?.NX && claimed.has(key)) return null;
        claimed.set(key, { value, opts });
        return 'OK';
      }
    );
  });

  it('writes as the moderator, claims the jti for 300 s, and audits as the moderator', async () => {
    const res = await call(await exchanged({ jti: 'x-ok' }));
    expect(res).toEqual({ status: 200, body: { count: 1 } });
    expect(write).toHaveBeenCalledWith({ items: [{ imageId: 101 }] }, MOD_ID);
    expect(claimed.get(`${REDIS_SYS_KEYS.RETOOL_ENDPOINT.EXCHANGE_JTI}:x-ok`)).toEqual({
      value: '1',
      opts: { NX: true, EX: 300 },
    });
    expect(trackerSessions).toEqual([{ user: expect.objectContaining({ id: MOD_ID }) }]);
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'test.rate', outcome: 'ok' })
    );
  });

  it('refuses a replay of the same token, and writes once', async () => {
    const token = await exchanged();
    expect((await call(token)).status).toBe(200);
    expect(await call(token)).toEqual({
      status: 401,
      body: { error: 'Exchanged token already used' },
    });
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('503s with exchange-unavailable and writes nothing when the jti claim fails', async () => {
    redisMock.sysRedis.set.mockRejectedValue(new Error('sys redis down'));
    expect(await call(await exchanged())).toEqual({
      status: 503,
      body: { error: 'exchange-unavailable' },
    });
    expect(write).not.toHaveBeenCalled();
  });

  it('503s and writes nothing when the jti claim never answers', async () => {
    const token = await exchanged();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let reached!: () => void;
      const claimStarted = new Promise<void>((resolve) => (reached = resolve));
      redisMock.sysRedis.set.mockImplementation(() => {
        reached();
        return new Promise(() => undefined);
      });
      const pending = call(token);
      await claimStarted;
      await vi.advanceTimersByTimeAsync(1000);
      expect(await pending).toEqual({ status: 503, body: { error: 'exchange-unavailable' } });
      expect(write).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('503s and writes nothing when the hub keys cannot be read', async () => {
    const token = await exchanged();
    hubKeysUnreachable.value = true;
    try {
      expect(await call(token)).toEqual({ status: 503, body: { error: 'exchange-unavailable' } });
    } finally {
      hubKeysUnreachable.value = false;
    }
    expect(write).not.toHaveBeenCalled();
    expect(jtiKeys()).toEqual([]);
  });

  it('refuses two items with 400, and the same token then works for one', async () => {
    const token = await exchanged();
    const two = await call(token, { items: [{ imageId: 101 }, { imageId: 102 }] });
    expect(two.status).toBe(400);
    expect(jtiKeys()).toEqual([]);
    expect((await call(token)).status).toBe(200);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('refuses an image other than the one the token names with 400, writing and claiming nothing; the same token then works once for its image', async () => {
    const token = await exchanged();
    const other = await call(token, { items: [{ imageId: 102 }] });
    expect(other).toEqual({
      status: 400,
      body: { error: 'An exchanged token acts on exactly one item, the one it names' },
    });
    expect(write).not.toHaveBeenCalled();
    expect(jtiKeys()).toEqual([]);
    expect((await call(token)).status).toBe(200);
    expect((await call(token)).status).toBe(401);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('a 429 does not use the token up', async () => {
    const token = await exchanged();
    mockMultiIncr.value = 31;
    expect((await call(token)).status).toBe(429);
    expect(jtiKeys()).toEqual([]);
    mockMultiIncr.value = 1;
    expect((await call(token)).status).toBe(200);
  });

  it.each([
    ['an act claim', { act: { sub: 'relay' } }],
    ['a service token (sub is the client)', { sub: 'knights' }],
    [
      'a block-bound token',
      {
        civitai_token_kind: 'block-exchange',
        civitai_app_block_id: 'apb',
        civitai_block_instance_id: 'i',
        civitai_max_browsing_level: 1,
      },
    ],
    ['another client', { client_id: 'other-app' }],
    ['another audience', { aud: 'http://localhost:3000/api/mod/image/kono-set-nsfw-level' }],
    ['no ModerationImageRating scope', { scope: 'AIServicesRead' }],
    ['an unknown scope name only', { scope: 'Bogus' }],
    [
      'a lifetime over 60 s',
      { iat: Math.floor(Date.now() / 1000) - 10, exp: Math.floor(Date.now() / 1000) + 3600 },
    ],
    ['another issuer', { iss: 'https://evil.test' }],
    ['no image_id', { image_id: undefined }],
    ['an image_id past int4', { image_id: 2147483648 }],
    ['an image_id that is a string', { image_id: '101' }],
    ['an image_id of zero', { image_id: 0 }],
  ])('refuses %s with 401 and writes nothing', async (_name, over) => {
    expect(await call(await exchanged(over))).toEqual({
      status: 401,
      body: { error: 'Invalid exchanged token' },
    });
    expect(write).not.toHaveBeenCalled();
    expect(jtiKeys()).toEqual([]);
  });

  it('refuses a token that is not an at+jwt (a session token) with 401', async () => {
    const token = await exchanged({}, { typ: 'JWT' });
    const res = await call(token);
    // Not an at+jwt, so it is looked up as an opaque key, which finds nothing.
    expect(res).toEqual({ status: 401, body: { error: 'Invalid API key' } });
    expect(mockGetSession).toHaveBeenCalledWith(token);
    expect(write).not.toHaveBeenCalled();
  });

  it('refuses a moderator demoted between the exchange and the call (read from the primary)', async () => {
    dbMock.dbWrite.user.findUnique.mockResolvedValue({
      isModerator: false,
      bannedAt: null,
      deletedAt: null,
    });
    expect(await call(await exchanged())).toEqual({
      status: 403,
      body: { error: 'Moderator role required' },
    });
    expect(write).not.toHaveBeenCalled();
    expect(jtiKeys()).toEqual([]);
  });

  it('refuses a moderator banned between the exchange and the call', async () => {
    dbMock.dbWrite.user.findUnique.mockResolvedValue({
      isModerator: true,
      bannedAt: new Date(),
      deletedAt: null,
    });
    expect((await call(await exchanged())).status).toBe(403);
    expect(write).not.toHaveBeenCalled();
  });

  it('refuses a user the bearer user read refuses', async () => {
    mockBearerUser.mockResolvedValue(null);
    expect((await call(await exchanged())).status).toBe(401);
    expect(write).not.toHaveBeenCalled();
  });

  it('is refused by a moderator endpoint that does not opt in', async () => {
    const handlerSpy = vi.fn().mockResolvedValue({ ok: true });
    const other = defineModeratorEndpoint('test.other', {
      summary: 'Other.',
      input: z.object({ items: z.array(z.unknown()) }),
      handler: handlerSpy,
    });
    expect(await call(await exchanged(), undefined, other as never)).toEqual({
      status: 401,
      body: { error: 'Invalid API key' },
    });
    expect(handlerSpy).not.toHaveBeenCalled();
    expect(mockGetSession).not.toHaveBeenCalled();
  });

  it('is refused by a moderator stream endpoint', async () => {
    const handlerSpy = vi.fn();
    const stream = defineModeratorStreamEndpoint('test.stream', { handler: handlerSpy });
    expect(await call(await exchanged(), undefined, stream as never)).toEqual({
      status: 401,
      body: { error: 'Invalid API key' },
    });
    expect(handlerSpy).not.toHaveBeenCalled();
  });
});

// The API-key client signals (src/server/auth/api-key-client-signals.ts) run where this endpoint
// resolves a bearer key itself, not only inside getServerAuthSession (mocked here, so it adds none).
describe('defineModeratorEndpoint runs the API-key client signals for the key it resolves', () => {
  const REJECTIONS_KEY = /^caches:privileged-route-rejections:\d+:203\.0\.113\.5$/;
  const callWith = async (session: Record<string, unknown>) => {
    mockGetSession.mockResolvedValue({
      user: { ...MOD, id: 9 },
      tokenScope: TokenScope.Full,
      ...session,
    });
    const { handler } = build();
    const { req, res } = createMocks({
      headers: {
        authorization: 'Bearer good',
        'cf-connecting-ip': '203.0.113.5',
        'cf-ray': 'test-ray',
      },
      body: { value: 1 },
    });
    await handler(req as never, res as never);
    return res._getStatusCode();
  };

  beforeEach(() => {
    // A fixture threshold: the signal is off while unset.
    setEnv({ API_KEY_REJECTED_CLIENT_THRESHOLD: 7 });
    redisMock.redis.get.mockReset().mockResolvedValue(null);
  });

  it('for a personal API key', async () => {
    expect(
      await callWith({ apiKeyId: 1, apiKeyType: 'User', subject: { type: 'apiKey', id: 1 } })
    ).toBe(200);
    await vi.waitFor(() =>
      expect(redisMock.redis.get).toHaveBeenCalledWith(expect.stringMatching(REJECTIONS_KEY))
    );
  });

  it('and not for an OAuth token', async () => {
    await callWith({
      apiKeyId: 2,
      apiKeyType: 'Access',
      subject: { type: 'oauth', id: 'client-1' },
    });
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    expect(redisMock.redis.get).not.toHaveBeenCalled();
  });
});
