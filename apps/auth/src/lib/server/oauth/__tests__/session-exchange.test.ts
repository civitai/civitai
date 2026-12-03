import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type * as RedisModule from '$lib/server/redis';
import type * as RequestModule from '$lib/server/auth/request';

// The session token exchange (token route → session-exchange.ts), end to end through the token route and
// the hub's real session verifier and revocation check (verifier.ts) over a fake sys store. Each refusal
// starts from the request the "issues" test proves is accepted and changes ONE thing, and asserts the
// logged reason, so a refusal test fails if the guard it names is removed.

const h = await vi.hoisted(async () => {
  const { generateKeyPairSync } = await import('node:crypto');
  const hub = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  process.env.NEXTAUTH_SECRET = 'session-exchange-test-secret';
  process.env.AUTH_JWT_PRIVATE_KEY = hub.privateKey;
  process.env.AUTH_JWT_PUBLIC_KEY = hub.publicKey;
  process.env.AUTH_JWT_KID = 'hub-test-kid';
  process.env.AUTH_JWT_ISSUER = 'https://auth.test';
  process.env.CIVITAI_MODERATION_USER_ID = '999';
  // No record of revocations already seen: each test's store is the whole answer.
  process.env.SESSION_REVOCATION_CACHE = 'off';
  return {
    hubPrivateKey: hub.privateKey,
    tables: {} as Record<string, Record<string, unknown>[]>,
    // The sys store: revocation markers (hashes and strings) and exchange records.
    sysHash: new Map<string, Map<string, string>>(),
    sysStrings: new Map<string, { value: string; ex?: number }>(),
    sysNull: false,
    sysReadThrows: false,
    rate: new Map<string, number>(),
    // Keys whose next `checkRateLimit` answers over the limit whatever the count, as when another
    // request spent the last of the budget between the exhausted check and the charge.
    rateRefuse: new Set<string>(),
    clientIp: '203.0.113.7' as string | null,
    logs: [] as Record<string, unknown>[],
    audit: [] as unknown[],
  };
});

type Row = Record<string, unknown>;

function matches(row: Row, [column, op, value]: [string, string, unknown]): boolean {
  const actual = row[column.includes('.') ? column.slice(column.indexOf('.') + 1) : column];
  const t = (v: unknown) => (v instanceof Date ? v.getTime() : v);
  switch (op) {
    case '=':
      return t(actual) === t(value);
    case 'is':
      return actual === value;
    case 'is not':
      return actual !== value;
    case '>':
      return actual instanceof Date && value instanceof Date && actual > value;
    case 'in':
      return (value as unknown[]).includes(actual);
    default:
      throw new Error(`the db fake does not implement operator "${op}"`);
  }
}

// Read-only: the exchange writes no row, and a write would throw here.
vi.mock('$lib/server/db/db', () => ({
  db: {
    selectFrom(table: string) {
      const where: [string, string, unknown][] = [];
      const run = () => (h.tables[table] ?? []).filter((r) => where.every((w) => matches(r, w)));
      const qb: Record<string, unknown> = {
        select: () => qb,
        innerJoin: () => qb,
        orderBy: () => qb,
        limit: () => qb,
        where: (column: string, op: string, value: unknown) => {
          if (typeof column === 'string') where.push([column, op, value]);
          return qb;
        },
        executeTakeFirst: async () => run()[0],
        execute: async () => run(),
      };
      return qb;
    },
  },
}));

vi.mock('$lib/server/redis', async (orig) => ({
  ...(await orig<typeof RedisModule>()),
  getRedis: () => null,
  getSysRedis: () =>
    h.sysNull
      ? null
      : {
          isReady: true,
          async hGet(key: string, field: string) {
            if (h.sysReadThrows) throw new Error('sys redis down');
            return h.sysHash.get(key)?.get(field) ?? null;
          },
          async get(key: string) {
            if (h.sysReadThrows) throw new Error('sys redis down');
            return h.sysStrings.get(key)?.value ?? null;
          },
          async set(key: string, value: string, opts?: { EX?: number }) {
            h.sysStrings.set(key, { value, ex: opts?.EX });
            return 'OK';
          },
        },
}));

vi.mock('$lib/server/auth/rate-limit', () => ({
  async checkRateLimit(bucket: string, id: string | null | undefined, limit: number) {
    if (!id) return true;
    const key = `${bucket}:${id}`;
    const n = (h.rate.get(key) ?? 0) + 1;
    h.rate.set(key, n);
    return n <= limit && !h.rateRefuse.has(key);
  },
  async isRateLimited(bucket: string, id: string | null | undefined, limit: number) {
    if (!id) return false;
    return (h.rate.get(`${bucket}:${id}`) ?? 0) >= limit;
  },
}));

vi.mock('$lib/server/axiom', () => ({
  logToAxiom: async (data: Record<string, unknown>) => {
    h.logs.push(data);
  },
  logAxiomError: async () => undefined,
}));
vi.mock('$lib/server/oauth/audit-log', () => ({
  logOAuthEvent: (...args: unknown[]) => {
    h.audit.push(args);
  },
}));
vi.mock('$lib/server/auth/request', async (orig) => ({
  ...(await orig<typeof RequestModule>()),
  getClientIp: () => h.clientIp,
}));

import { SignJWT, importPKCS8, jwtVerify, createLocalJWKSet, type JSONWebKeySet } from 'jose';
import { TokenScope } from '@civitai/auth/token-scope';
import { generateSecretHash } from '@civitai/auth/secret-hash';
import { SESSION_REGISTRY_KEYS } from '@civitai/auth';
import { POST as tokenPOST } from '../../../../routes/api/auth/oauth/token/+server';
import { POST as introspectPOST } from '../../../../routes/api/auth/oauth/introspect/+server';
import { GET as jwksGET } from '../../../../routes/.well-known/jwks.json/+server';
import { invalidateRoleCache } from '../access';
import { KNIGHTS_CLIENT_ID, KNIGHTS_RATING_PATH } from './fixtures/knights-rating-resource';

const NOW = 1_800_000_000; // a fixed second, so lifetimes are exact
const ISSUER = 'https://auth.test';
const RESOURCE = `https://site.test${KNIGHTS_RATING_PATH}`;
const OLD_RESOURCE = 'https://orchestration.test';
const KNIGHTS = KNIGHTS_CLIENT_ID;
const IMAGE_ID = '7';
const OTHER = 'other-confidential';
const WORKER = 'worker-client';
const SECRET = 'client-secret-value';
const USER_ID = 42;
const SESSION_TOKEN_TYPE = 'urn:civitai:token-type:session';
const TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange';
const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';
const RATING = 'ModerationImageRating';

function client(id: string, over: Row = {}): Row {
  return {
    id,
    secret: generateSecretHash(SECRET),
    isConfidential: true,
    tokenRateLimit: null,
    userId: -1,
    accessMode: 'open',
    grants: ['client_credentials'],
    allowedScopes: TokenScope.ModerationImageRating,
    ...over,
  };
}

function sessionRegistry(over: Row = {}) {
  return JSON.stringify([
    { resource: RESOURCE, scopes: [RATING], sessionApps: [KNIGHTS], maxTtl: 60, ...over },
  ]);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW * 1000);
  h.tables = {
    OauthClient: [
      client(KNIGHTS),
      client(OTHER),
      client(WORKER, { grants: ['urn:ietf:params:oauth:grant-type:token-exchange'] }),
    ],
    User: [
      {
        id: USER_ID,
        username: 'mod',
        deletedAt: null,
        bannedAt: null,
        muted: false,
        isModerator: true,
      },
    ],
    UserRole: [],
  };
  h.sysHash.clear();
  h.sysStrings.clear();
  h.sysNull = false;
  h.sysReadThrows = false;
  h.rate.clear();
  h.rateRefuse.clear();
  h.clientIp = '203.0.113.7';
  h.logs = [];
  h.audit = [];
  invalidateRoleCache();
  process.env.AUTH_JWT_ISSUER = ISSUER;
  process.env.OAUTH_SESSION_EXCHANGE_RESOURCES = sessionRegistry();
  process.env.OAUTH_EXCHANGE_RESOURCES = JSON.stringify([
    { resource: OLD_RESOURCE, scopes: ['AIServicesRead'], apps: ['some-app'] },
  ]);
});

afterEach(() => {
  vi.useRealTimers();
});

let jtiSeq = 0;

/** A hub session token as the hub signs it: ES256, `typ: JWT`, for USER_ID, a root session. */
async function sessionToken(over: Row = {}): Promise<string> {
  const claims: Row = {
    sub: String(USER_ID),
    jti: `sess-${++jtiSeq}`,
    signedAt: NOW * 1000 - 60_000,
    iat0: NOW * 1000 - 60_000,
    iat: NOW - 60,
    exp: NOW + 3600,
    ...over,
  };
  for (const [k, v] of Object.entries(claims)) if (v === undefined) delete claims[k];
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'ES256', typ: 'JWT', kid: 'hub-test-kid' })
    .setIssuer(ISSUER)
    .sign(await importPKCS8(h.hubPrivateKey, 'ES256'));
}

const basic = (id: string, secret = SECRET) =>
  `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;

async function exchange(
  subject: string,
  opts: { caller?: string; params?: Row; extra?: [string, string][] } = {}
) {
  const form = new URLSearchParams();
  const params: Row = {
    grant_type: TOKEN_EXCHANGE_GRANT,
    subject_token: subject,
    subject_token_type: SESSION_TOKEN_TYPE,
    resource: RESOURCE,
    image_id: IMAGE_ID,
    ...opts.params,
  };
  for (const [k, v] of Object.entries(params)) if (v !== undefined) form.append(k, String(v));
  for (const [k, v] of opts.extra ?? []) form.append(k, v);
  const request = new Request('https://auth.test/api/auth/oauth/token', {
    method: 'POST',
    body: form,
    headers: { authorization: basic(opts.caller ?? KNIGHTS) },
  });
  const res = await tokenPOST({ request } as never);
  return {
    status: res.status,
    cacheControl: res.headers.get('cache-control'),
    body: (await res.json()) as Row,
  };
}

async function verifyLikeTheSite(token: string, audience = RESOURCE) {
  const jwks = (await (await jwksGET({} as never)).json()) as JSONWebKeySet;
  return jwtVerify(token, createLocalJWKSet(jwks), {
    algorithms: ['ES256'],
    issuer: ISSUER,
    audience,
    typ: 'at+jwt',
    clockTolerance: 0,
    currentDate: new Date(NOW * 1000),
    requiredClaims: ['exp', 'iat', 'jti', 'sub', 'aud', 'client_id'],
  });
}

const sessionLogs = () => h.logs.filter((l) => l.event === 'session_exchange');
const lastReason = () => sessionLogs().at(-1)?.reason;
const issued = () => sessionLogs().filter((l) => l.result === 'issued');
const records = () => [...h.sysStrings.keys()].filter((k) => k.startsWith('oauth:xchg:'));

describe('session token exchange — issues', () => {
  it('mints a 60 s at+jwt for the resource, naming Knights, with no act, and stores its record', async () => {
    const subject = await sessionToken({ jti: 'sess-root' });
    const res = await exchange(subject);
    expect(res.status).toBe(200);
    expect(res.cacheControl).toBe('no-store');
    expect(res.body).toMatchObject({
      issued_token_type: ACCESS_TOKEN_TYPE,
      token_type: 'Bearer',
      expires_in: 60,
      scope: RATING,
    });
    const { payload } = await verifyLikeTheSite(res.body.access_token as string);
    expect(payload.sub).toBe('42');
    expect(payload.client_id).toBe(KNIGHTS);
    expect(payload.aud).toBe(RESOURCE);
    expect(payload.scope).toBe(RATING);
    expect(payload.exp! - payload.iat!).toBe(60);
    expect(payload.image_id).toBe(Number(IMAGE_ID));
    expect(payload.act).toBeUndefined();
    expect(payload.civitai_token_kind).toBeUndefined();

    expect(records()).toEqual([`oauth:xchg:${payload.jti}`]);
    const record = JSON.parse(h.sysStrings.get(`oauth:xchg:${payload.jti}`)!.value);
    expect(record).toEqual({
      kind: 'session-exchange',
      sid: 'sess-root', // a root session's family is its own jti
      sessionJti: 'sess-root',
      userId: 42,
      clientId: KNIGHTS,
      resource: RESOURCE,
      scopeBits: 17179869184,
      exp: NOW + 60,
    });
    expect(issued()).toHaveLength(1);
  });

  it('records the family id of a refreshed session', async () => {
    const res = await exchange(await sessionToken({ jti: 'sess-child', sid: 'sess-family' }));
    expect(res.status).toBe(200);
    const { payload } = await verifyLikeTheSite(res.body.access_token as string);
    const record = JSON.parse(h.sysStrings.get(`oauth:xchg:${payload.jti}`)!.value);
    expect(record.sid).toBe('sess-family');
    expect(record.sessionJti).toBe('sess-child');
  });

  it('never outlives the session', async () => {
    const res = await exchange(await sessionToken({ exp: NOW + 20 }));
    expect(res.status).toBe(200);
    expect(res.body.expires_in).toBe(20);
  });

  it('caps the lifetime at the resource maxTtl', async () => {
    process.env.OAUTH_SESSION_EXCHANGE_RESOURCES = sessionRegistry({ maxTtl: 30 });
    const res = await exchange(await sessionToken());
    expect(res.status).toBe(200);
    expect(res.body.expires_in).toBe(30);
  });
});

describe('session token exchange — the subject session', () => {
  it('refuses an impersonation session, inside its impExp', async () => {
    const res = await exchange(
      await sessionToken({ impersonatedBy: 7, impExp: NOW * 1000 + 600_000 })
    );
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_grant');
    expect(lastReason()).toBe('impersonation session');
    expect(records()).toEqual([]);
  });

  it('refuses a revoked session (its token marked invalid)', async () => {
    const subject = await sessionToken({ jti: 'sess-revoked' });
    h.sysHash.set(SESSION_REGISTRY_KEYS.tokenState, new Map([['sess-revoked', 'invalid']]));
    const res = await exchange(subject);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_grant');
    expect(lastReason()).toBe('session not valid');
  });

  it('refuses a signed-out session (its family marked invalid)', async () => {
    const subject = await sessionToken({ jti: 'sess-out', sid: 'fam-out' });
    h.sysHash.set(SESSION_REGISTRY_KEYS.familyState, new Map([['fam-out', 'invalid']]));
    const res = await exchange(subject);
    expect(res.status).toBe(400);
    expect(lastReason()).toBe('session not valid');
  });

  it('503s when the revocation read fails, rather than allowing the session as unknown', async () => {
    h.sysReadThrows = true;
    const res = await exchange(await sessionToken());
    expect(res.status).toBe(503);
    expect(res.body.error).toBe('temporarily_unavailable');
    expect(lastReason()).toBe('revocation unconfirmed');
    expect(records()).toEqual([]);
  });

  it('503s when there is no sys store to read', async () => {
    h.sysNull = true;
    const res = await exchange(await sessionToken());
    expect(res.status).toBe(503);
    expect(lastReason()).toBe('revocation unconfirmed');
  });

  it("refuses a `purpose: 'swap'` token", async () => {
    const res = await exchange(await sessionToken({ purpose: 'swap' }));
    expect(res.status).toBe(400);
    expect(lastReason()).toBe('session not valid');
  });

  it('refuses a session without a jti', async () => {
    const res = await exchange(await sessionToken({ jti: undefined }));
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_grant');
    expect(lastReason()).toBe('session without jti');
    expect(records()).toEqual([]);
  });

  it('refuses a session whose subject is not a user id', async () => {
    const res = await exchange(await sessionToken({ sub: 'service:x' }));
    expect(res.status).toBe(400);
    expect(lastReason()).toBe('session subject not a user');
  });

  it('refuses a token not signed by the hub', async () => {
    const { generateKeyPairSync } = await import('node:crypto');
    const other = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const forged = await new SignJWT({ sub: '42', jti: 'f', exp: NOW + 600 })
      .setProtectedHeader({ alg: 'ES256', typ: 'JWT' })
      .setIssuer(ISSUER)
      .sign(await importPKCS8(other.privateKey, 'ES256'));
    const res = await exchange(forged);
    expect(res.status).toBe(400);
    expect(lastReason()).toBe('session not valid');
  });

  it('refuses a banned user', async () => {
    h.tables.User[0].bannedAt = new Date(NOW * 1000 - 1000);
    const res = await exchange(await sessionToken());
    expect(res.status).toBe(400);
    expect(lastReason()).toBe('user banned');
  });

  it('refuses a live session of a user who is not a moderator', async () => {
    h.tables.User[0].isModerator = false;
    const res = await exchange(await sessionToken());
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_grant');
    expect(lastReason()).toBe('not a moderator');
  });
});

describe('session token exchange — the image', () => {
  const MISS_KEY = 'oauth:token-exchange-miss:knights:203.0.113.7';

  it('carries the largest image id', async () => {
    const res = await exchange(await sessionToken(), { params: { image_id: '2147483647' } });
    expect(res.status).toBe(200);
    const { payload } = await verifyLikeTheSite(res.body.access_token as string);
    expect(payload.image_id).toBe(2147483647);
  });

  it.each([
    ['no image_id', undefined],
    ['an id past int4', '2147483648'],
    ['a leading zero', '07'],
    ['a sign', '+7'],
    ['a negative id', '-7'],
    ['zero', '0'],
    ['a decimal', '7.0'],
    ['an empty value', ''],
  ])('refuses %s, minting nothing and charging no subject miss', async (_label, image_id) => {
    const res = await exchange(await sessionToken(), { params: { image_id } });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_request');
    expect(lastReason()).toBe('exactly one valid image_id is required');
    expect(records()).toEqual([]);
    expect(issued()).toHaveLength(0);
    expect(h.rate.has(MISS_KEY)).toBe(false);
  });

  it('refuses a repeated image_id, even when both name the same image', async () => {
    const res = await exchange(await sessionToken(), { extra: [['image_id', IMAGE_ID]] });
    expect(res.status).toBe(400);
    expect(lastReason()).toBe('exactly one valid image_id is required');
    expect(records()).toEqual([]);
  });
});

describe('session token exchange — limits', () => {
  // The limits in oauth/rate-limit.ts: 30 subject misses a minute per (client, IP), 600 exchanges a
  // minute per client without its own tokenRateLimit.
  const MISS_KEY = 'oauth:token-exchange-miss:knights:203.0.113.7';
  const CLIENT_KEY = 'oauth:token-exchange:knights';

  it('answers 429 once the subject misses pass their limit', async () => {
    h.rate.set(MISS_KEY, 29);
    const last = await exchange('not-a-session');
    expect(last.status).toBe(400);
    expect(lastReason()).toBe('session not valid');
    const over = await exchange('not-a-session');
    expect(over.status).toBe(429);
    expect(over.body.error).toBe('rate_limited');
    expect(lastReason()).toBe('subject miss limit');
  });

  it('answers 429 for a client past its limit before reading the session', async () => {
    h.rate.set(CLIENT_KEY, 600);
    const res = await exchange('not-a-session');
    expect(res.status).toBe(429);
    expect(lastReason()).toBe('client limit');
    // Refused before the subject: no miss charged, no user known.
    expect(h.rate.has(MISS_KEY)).toBe(false);
    expect(sessionLogs().at(-1)?.userId).toBeUndefined();
  });

  it('answers 429 when the client budget runs out after the session checks', async () => {
    h.rateRefuse.add(CLIENT_KEY);
    const res = await exchange(await sessionToken());
    expect(res.status).toBe(429);
    expect(lastReason()).toBe('client limit');
    // Refused after the subject: the user is known, nothing minted.
    expect(sessionLogs().at(-1)?.userId).toBe(USER_ID);
    expect(records()).toEqual([]);
  });
});

describe('session token exchange — the caller and the resource', () => {
  it('refuses a confidential client other than Knights presenting a session', async () => {
    const res = await exchange(await sessionToken(), { caller: OTHER });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_target');
    expect(lastReason()).toBe('caller not listed for resource');
  });

  it('refuses a client id with no client row', async () => {
    const res = await exchange(await sessionToken(), { caller: 'no-such-client' });
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('invalid_client');
    expect(res.body.access_token).toBeUndefined();
  });

  it('refuses a disabled Knights client', async () => {
    h.tables.OauthClient[0].accessMode = 'disabled';
    const res = await exchange(await sessionToken());
    expect(res.status).toBe(400);
    expect(lastReason()).toBe('caller disabled');
  });

  it('refuses a wrong client secret', async () => {
    h.tables.OauthClient[0].secret = generateSecretHash('another-secret');
    const res = await exchange(await sessionToken());
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('invalid_client');
  });

  it('refuses a session for a resource only the access-token registry has', async () => {
    const res = await exchange(await sessionToken(), { params: { resource: OLD_RESOURCE } });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_target');
    expect(lastReason()).toBe('resource not registered');
  });

  it('refuses Knights on the access-token path: no resource lists it in apps', async () => {
    const res = await exchange('an-opaque-access-token', {
      params: { subject_token_type: ACCESS_TOKEN_TYPE, resource: OLD_RESOURCE },
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('unauthorized_client');
    const access = h.logs.filter((l) => l.event === 'token_exchange');
    expect(access.at(-1)?.reason).toBe('caller not listed for resource');
    expect(sessionLogs()).toEqual([]);
  });

  it('answers a session exchange sent with worker credentials itself, never with the worker grant', async () => {
    const res = await exchange(await sessionToken(), { caller: WORKER });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_target');
    expect(lastReason()).toBe('caller not listed for resource');
    expect(res.body.scope).toBeUndefined();
  });

  it('answers an unlisted caller exactly as an unregistered resource', async () => {
    const unlisted = await exchange(await sessionToken(), { caller: OTHER });
    const unregistered = await exchange(await sessionToken(), {
      params: { resource: 'https://unregistered.test/x' },
    });
    expect(lastReason()).toBe('resource not registered');
    expect({ status: unlisted.status, body: unlisted.body }).toEqual({
      status: unregistered.status,
      body: unregistered.body,
    });
  });

  it('refuses a requested scope outside the ceiling', async () => {
    const res = await exchange(await sessionToken(), { params: { scope: 'AIServicesRead' } });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_scope');
    expect(lastReason()).toBe('scope outside grant');
  });

  it('refuses when the caller is not allowed the resource scope (empty ceiling)', async () => {
    h.tables.OauthClient[0].allowedScopes = TokenScope.UserRead;
    const res = await exchange(await sessionToken());
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_scope');
    expect(lastReason()).toBe('empty scope');
  });

  it('refuses everything when the session registry is unset', async () => {
    delete process.env.OAUTH_SESSION_EXCHANGE_RESOURCES;
    const res = await exchange(await sessionToken());
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_target');
  });
});

describe('session token exchange — what it logs', () => {
  const JWT_SHAPE = /eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/;

  it('logs no session, token or client secret value, on an issue or on a refusal', async () => {
    const consoleCalls: unknown[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        consoleCalls.push(args);
      })
    );
    try {
      const subject = await sessionToken();
      const issued = await exchange(subject);
      expect(issued.status).toBe(200);
      const minted = String(issued.body.access_token);
      await exchange(subject, { caller: OTHER });
      await exchange(subject, { caller: KNIGHTS, params: { scope: 'AIServicesRead' } });
      await exchange(`${subject}x`);
      h.tables.User[0].isModerator = false;
      await exchange(await sessionToken());

      // The scan can see what it looks for, and there is something to scan.
      expect(subject).toMatch(JWT_SHAPE);
      expect(minted).toMatch(JWT_SHAPE);
      expect(sessionLogs().length).toBeGreaterThanOrEqual(5);

      const logged = JSON.stringify([h.logs, h.audit, consoleCalls]);
      expect(logged).not.toContain(subject);
      expect(logged).not.toContain(minted);
      expect(logged).not.toContain(SECRET);
      expect(logged).not.toMatch(JWT_SHAPE);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe('a minted session-exchange token is inert elsewhere at the hub', () => {
  it('reads as inactive at introspection, at the record check (everything before it passes)', async () => {
    const minted = await exchange(await sessionToken());
    expect(minted.status).toBe(200);
    // Then the URL added to the access-token registry (which empties the session registry), with Knights
    // an app and an introspector listed, so introspection gets as far as the record.
    process.env.OAUTH_EXCHANGE_RESOURCES = JSON.stringify([
      { resource: RESOURCE, scopes: ['AIServicesRead'], apps: [KNIGHTS], introspectors: [OTHER] },
    ]);
    const request = new Request('https://auth.test/api/auth/oauth/introspect', {
      method: 'POST',
      body: new URLSearchParams({ token: String(minted.body.access_token) }),
      headers: { authorization: basic(OTHER) },
    });
    const res = await introspectPOST({ request } as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ active: false });
    const inactive = h.logs.filter((l) => l.event === 'token_exchange_introspect');
    expect(inactive.map((l) => l.reason)).toEqual(['record does not match token']);
  });

  it('is refused as a subject by the client exchange', async () => {
    const minted = await exchange(await sessionToken());
    expect(minted.status).toBe(200);
    // The client exchange's target registry, with Knights listed as a relay of it.
    process.env.OAUTH_EXCHANGE_RESOURCES = JSON.stringify([
      { resource: OLD_RESOURCE, scopes: ['AIServicesRead'], apps: ['some-app'], relays: [KNIGHTS] },
    ]);
    const res = await exchange(String(minted.body.access_token), {
      params: { subject_token_type: ACCESS_TOKEN_TYPE, resource: OLD_RESOURCE },
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_grant');
    const clientExchange = h.logs.filter((l) => l.event === 'client_token_exchange');
    expect(clientExchange.map((l) => [l.result, l.reason])).toEqual([
      ['refused', 'subject is not a service token'],
    ]);
  });

  it('is refused as a session subject: an at+jwt is not a session', async () => {
    const minted = await exchange(await sessionToken());
    const res = await exchange(String(minted.body.access_token));
    expect(res.status).toBe(400);
    expect(lastReason()).toBe('session not valid');
  });
});
