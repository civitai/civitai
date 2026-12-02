import { createHash } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type DatabaseConnection,
  type Dialect,
} from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Flipt from '$lib/server/flipt';

/**
 * The recipe runner grant (`urn:civitai:grant:runner`), end to end through the token route against
 * Postgres. Each refusal starts from the request the "issues" test proves is accepted and changes ONE
 * thing, so a refusal test fails if the check it names is removed.
 */

const h = vi.hoisted(() => {
  vi.stubEnv('NEXTAUTH_SECRET', 'pglite-test-secret');
  vi.stubEnv('CIVITAI_MODERATION_USER_ID', '999');
  return {
    db: { current: null as unknown },
    flagOn: true,
    /** 'up': the in-memory store; 'down': no client; 'throws': every call rejects. */
    redisMode: 'up' as 'up' | 'down' | 'throws',
    counters: new Map<string, number>(),
    axiom: [] as unknown[],
  };
});

vi.mock('$lib/server/db/db', () => ({
  get db() {
    if (!h.db.current) throw new Error('the pglite client was not installed for this test');
    return h.db.current;
  },
}));
// The rate-limit store: a fixed-window counter per key, as the limiter's script keeps it.
vi.mock('$lib/server/redis', () => {
  const consume = async (_: string, options: { keys: string[] }) => {
    if (h.redisMode === 'throws') throw new Error('redis down');
    const key = options.keys[0];
    const count = (h.counters.get(key) ?? 0) + 1;
    h.counters.set(key, count);
    return [count, 60];
  };
  const store = {
    evalSha: consume,
    eval: consume,
    get: async (key: string) => {
      if (h.redisMode === 'throws') throw new Error('redis down');
      const count = h.counters.get(key);
      return count === undefined ? null : String(count);
    },
  };
  return { getRedis: () => (h.redisMode === 'down' ? null : store), getSysRedis: () => null };
});
vi.mock('$lib/server/flipt', async (importOriginal) => ({
  ...(await importOriginal<typeof Flipt>()),
  isGlobalFlagOn: async () => h.flagOn,
}));
vi.mock('$lib/server/axiom', () => ({
  logToAxiom: vi.fn(async (entry: unknown) => void h.axiom.push(entry)),
  logAxiomError: vi.fn(async (entry: unknown) => void h.axiom.push(entry)),
}));
vi.mock('$lib/server/auth/request', () => ({ getClientIp: () => '203.0.113.9' }));

const { POST } = await import('../../../../routes/api/auth/oauth/token/+server');
const { oauthServer } = await import('../server');
const { toOAuthRequest, newOAuthResponse } = await import('../http');
const { RUNNER_TOKEN_SCOPE } = await import('../runner-client');
const { RUNNER_GRANT } = await import('../runner-grant');
const { generateSecretHash } = await import('@civitai/auth/secret-hash');

const USER = 6200;
const RUNNER = 'recipe-runner';
const SECRET = 'runner-client-secret';
const AUTHORIZATION = 'rra_1';
const HANDLE = 'aGFuZGxlLWZvci10aGUtcnVubmVyLWF1dGhvcml6YXRpb24';
const HANDLE_HASH = createHash('sha256').update(HANDLE).digest('hex');
const WRONG_HANDLE = 'd3JvbmctaGFuZGxlLWZvci10aGUtcnVubmVyLWF1dGhvcml6YXRpb24';
const HOUR = 60 * 60 * 1000;

const PRELUDE = `
  CREATE TABLE "User" (
    "id" INTEGER PRIMARY KEY, "username" TEXT, "email" TEXT, "flags" INTEGER NOT NULL DEFAULT 0,
    "muted" BOOLEAN NOT NULL DEFAULT false, "bannedAt" TIMESTAMP, "deletedAt" TIMESTAMP,
    "meta" JSONB NOT NULL DEFAULT '{}'
  );
  CREATE TABLE "ApiKey" (
    "id" SERIAL PRIMARY KEY, "key" TEXT NOT NULL, "name" TEXT, "tokenScope" INTEGER NOT NULL,
    "tokenScopeWide" TEXT, "userId" INTEGER, "type" TEXT, "expiresAt" TIMESTAMP, "clientId" TEXT,
    "mintOrigin" TEXT, "refreshFamilyId" TEXT
  );
  CREATE TABLE "UserRole" ("userId" INTEGER, "role" TEXT);
  CREATE TABLE "OauthClient" (
    "id" TEXT PRIMARY KEY, "userId" INTEGER, "grants" TEXT[] NOT NULL DEFAULT '{}',
    "isConfidential" BOOLEAN NOT NULL DEFAULT false, "secret" TEXT, "allowedScopes" TEXT NOT NULL DEFAULT '1',
    "skipConsent" BOOLEAN NOT NULL DEFAULT false, "accessMode" TEXT NOT NULL DEFAULT 'open',
    "tokenRateLimit" INTEGER, "redirectUris" TEXT[] NOT NULL DEFAULT '{}', "name" TEXT,
    "allowedOrigins" TEXT[] NOT NULL DEFAULT '{}'
  );
  CREATE TABLE "OauthConsent" (
    "userId" INTEGER NOT NULL, "clientId" TEXT NOT NULL, "scope" TEXT NOT NULL DEFAULT '1',
    "buzzLimit" JSONB, "offlineGrantedAt" TIMESTAMP(3), "offlineBuzzLimit" INTEGER,
    "offlineBuzzPeriod" TEXT, PRIMARY KEY ("userId", "clientId")
  );
  CREATE TABLE runner_client_bindings (
    runner_client_id TEXT PRIMARY KEY, app_block_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active'
  );
  CREATE TABLE runner_run_authorizations (
    id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, runner_client_id TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL, expires_at TIMESTAMPTZ NOT NULL, revoked_at TIMESTAMPTZ,
    revoked_reason TEXT, handle_hash TEXT
  );
`;

let pg: PGlite;

function pgliteDialect(db: PGlite): Dialect {
  const connection: DatabaseConnection = {
    async executeQuery(compiled) {
      const result = await db.query(compiled.sql, compiled.parameters as unknown[]);
      return { rows: result.rows as never[], numAffectedRows: BigInt(result.affectedRows ?? 0) };
    },
    // eslint-disable-next-line require-yield
    async *streamQuery() {
      throw new Error('not streamed');
    },
  };
  const noop = async () => undefined;
  return {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => ({
      init: noop,
      acquireConnection: async () => connection,
      beginTransaction: noop,
      commitTransaction: noop,
      rollbackTransaction: noop,
      releaseConnection: noop,
      destroy: noop,
    }),
    createIntrospector: (kysely) => new PostgresIntrospector(kysely),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  };
}

type Body = Record<string, string | undefined>;

/** The accepted request, with `override` applied (undefined drops a field). */
async function post(override: Body = {}) {
  const fields: Body = {
    grant_type: RUNNER_GRANT,
    client_id: RUNNER,
    client_secret: SECRET,
    authorization_id: AUTHORIZATION,
    authorization_handle: HANDLE,
    ...override,
  };
  const form = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) form.set(k, v);
  const res = await POST({
    request: new Request('https://auth.civitai.com/api/auth/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    }),
  } as never);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** The reason the last `runner_grant.refused` audit event gave. */
function lastRefusal() {
  const events = h.axiom.filter(
    (e) => (e as { type?: string }).type === 'runner_grant.refused'
  ) as { metadata: { reason: string; outcome: string } }[];
  return events.at(-1)?.metadata;
}

const rows = async () =>
  (
    await pg.query<{
      key: string;
      type: string;
      userId: number;
      clientId: string;
      s: string;
      mintOrigin: string | null;
      expiresAt: Date;
    }>(
      `SELECT "key", "type", "userId", "clientId", COALESCE("tokenScopeWide", "tokenScope"::text) AS s,
              "mintOrigin", "expiresAt" FROM "ApiKey" ORDER BY "id"`
    )
  ).rows;

const INVALID_GRANT = {
  status: 400,
  body: { error: 'invalid_grant', error_description: 'The authorization cannot be used' },
};
const UNAUTHORIZED_CLIENT = {
  status: 400,
  body: { error: 'unauthorized_client', error_description: 'This client may not use this grant' },
};

beforeEach(async () => {
  h.flagOn = true;
  h.redisMode = 'up';
  h.counters.clear();
  h.axiom.length = 0;
  pg = await PGlite.create();
  await pg.exec(PRELUDE);
  h.db.current = new Kysely({ dialect: pgliteDialect(pg) });
  const now = Date.now();
  await pg.query(`INSERT INTO "User" ("id", "username") VALUES ($1, 'runner-user')`, [USER]);
  await pg.query(
    `INSERT INTO "OauthClient" ("id", "userId", "isConfidential", "skipConsent", "accessMode", "grants", "secret")
     VALUES ($1, -1, true, false, 'open', $2, $3)`,
    [RUNNER, ['authorization_code', 'refresh_token', RUNNER_GRANT], generateSecretHash(SECRET)]
  );
  await pg.query(
    `INSERT INTO runner_client_bindings (runner_client_id, app_block_id, status) VALUES ($1, 'ab_1', 'active')`,
    [RUNNER]
  );
  await pg.query(
    `INSERT INTO "OauthConsent" ("userId", "clientId", "offlineGrantedAt", "offlineBuzzLimit", "offlineBuzzPeriod")
     VALUES ($1, $2, $3, 100, 'day')`,
    [USER, RUNNER, new Date(now - 2 * HOUR)]
  );
  await pg.query(
    `INSERT INTO runner_run_authorizations (id, user_id, runner_client_id, created_at, expires_at, handle_hash)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [AUTHORIZATION, USER, RUNNER, new Date(now - HOUR), new Date(now + 24 * HOUR), HANDLE_HASH]
  );
});

afterEach(async () => {
  h.db.current = null;
  await pg.close();
});

describe('the runner grant', () => {
  it('issues a 15-minute opaque access token with exactly RunnerMint | UserRead, and no refresh token', async () => {
    const before = Date.now();
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      access_token: expect.any(String),
      token_type: 'Bearer',
      expires_in: 900,
      scope: Number(RUNNER_TOKEN_SCOPE),
    });
    expect(res.body).not.toHaveProperty('refresh_token');
    const [row, ...rest] = await rows();
    expect(rest).toEqual([]);
    expect(row).toMatchObject({
      key: generateSecretHash(res.body.access_token as string),
      type: 'Access',
      userId: USER,
      clientId: RUNNER,
      s: String(RUNNER_TOKEN_SCOPE),
      mintOrigin: 'runner_authorization',
    });
    const ttl = row.expiresAt.getTime() - before;
    expect(ttl).toBeGreaterThan(14 * 60 * 1000);
    expect(ttl).toBeLessThanOrEqual(15 * 60 * 1000 + 5000);
  });

  it("deletes only that user's expired runner tokens for that client", async () => {
    const past = new Date(Date.now() - HOUR);
    const insert = (userId: number, clientId: string, mintOrigin: string, key: string) =>
      pg.query(
        `INSERT INTO "ApiKey" ("key", "tokenScope", "userId", "type", "expiresAt", "clientId", "mintOrigin")
         VALUES ($1, 1, $2, 'Access', $3, $4, $5)`,
        [key, userId, past, clientId, mintOrigin]
      );
    await insert(USER, RUNNER, 'runner_authorization', 'expired-runner');
    await insert(USER + 1, RUNNER, 'runner_authorization', 'other-user');
    await insert(USER, 'other-client', 'runner_authorization', 'other-client');
    await insert(USER, RUNNER, 'auth_code', 'other-origin');

    expect((await post()).status).toBe(200);

    const keys = (await rows()).map((r) => r.key);
    expect(keys).not.toContain('expired-runner');
    expect(keys).toEqual(expect.arrayContaining(['other-user', 'other-client', 'other-origin']));
    expect(keys).toHaveLength(4);
  });

  describe('answers one invalid_grant for every authorization, handle, consent or user check', () => {
    const cases: [string, string, () => Promise<unknown>, Body?][] = [
      [
        'an unknown authorization',
        'authorization not found',
        () => Promise.resolve(),
        { authorization_id: 'rra_missing' },
      ],
      [
        "another client's authorization",
        'authorization of another client',
        () => pg.query(`UPDATE runner_run_authorizations SET runner_client_id = 'other-runner'`),
      ],
      [
        'a revoked authorization',
        'authorization revoked',
        () => pg.query(`UPDATE runner_run_authorizations SET revoked_at = now()`),
      ],
      [
        'an expired authorization',
        'authorization expired',
        () =>
          pg.query(`UPDATE runner_run_authorizations SET expires_at = now() - interval '1 second'`),
      ],
      [
        'an authorization whose handle is not set yet (NULL hash)',
        'authorization has no handle',
        () => pg.query(`UPDATE runner_run_authorizations SET handle_hash = NULL`),
      ],
      [
        'a stored hash that is not 32 bytes of hex',
        'handle does not match',
        () =>
          pg.query(`UPDATE runner_run_authorizations SET handle_hash = $1`, [HANDLE_HASH.slice(2)]),
      ],
      [
        'a wrong handle',
        'handle does not match',
        () => Promise.resolve(),
        { authorization_handle: WRONG_HANDLE },
      ],
      ['no consent', 'no offline grant', () => pg.query(`DELETE FROM "OauthConsent"`)],
      [
        'a consent without the offline grant',
        'no offline grant',
        () => pg.query(`UPDATE "OauthConsent" SET "offlineGrantedAt" = NULL`),
      ],
      [
        'an offline grant without a cap',
        'no offline cap',
        () =>
          pg.query(
            `UPDATE "OauthConsent" SET "offlineBuzzLimit" = NULL, "offlineBuzzPeriod" = NULL`
          ),
      ],
      [
        'an offline cap of zero',
        'no offline cap',
        () => pg.query(`UPDATE "OauthConsent" SET "offlineBuzzLimit" = 0`),
      ],
      [
        'an offline cap with an unknown period',
        'no offline cap',
        () => pg.query(`UPDATE "OauthConsent" SET "offlineBuzzPeriod" = 'year'`),
      ],
      [
        'an authorization made before the offline grant',
        'authorization predates offline grant',
        () => pg.query(`UPDATE "OauthConsent" SET "offlineGrantedAt" = now()`),
      ],
      ['a banned user', 'user banned', () => pg.query(`UPDATE "User" SET "bannedAt" = now()`)],
      ['a deleted user', 'user deleted', () => pg.query(`UPDATE "User" SET "deletedAt" = now()`)],
      ['a memorialized user', 'user memorialized', () => pg.query(`UPDATE "User" SET "flags" = 4`)],
      ['a muted user', 'user muted', () => pg.query(`UPDATE "User" SET "muted" = true`)],
      [
        'a system account',
        'system account',
        () => pg.query(`UPDATE "User" SET "meta" = '{"systemAccount": true}'`),
      ],
    ];

    it.each(cases)('refuses %s', async (_, reason, arrange, override) => {
      await arrange();
      expect(await post(override)).toEqual(INVALID_GRANT);
      expect(lastRefusal()).toMatchObject({ reason, outcome: 'miss' });
      expect(await rows()).toEqual([]);
    });
  });

  describe('answers unauthorized_client while the client may not use the grant', () => {
    it.each([
      [
        'the offline-grant flag is off',
        'offline grant flag off',
        async () => void (h.flagOn = false),
      ],
      [
        'the client does not hold the grant',
        'grant not enabled for client',
        () =>
          pg.query(
            `UPDATE "OauthClient" SET "grants" = ARRAY['authorization_code', 'refresh_token']`
          ),
      ],
      [
        "the runner's binding is suspended",
        'runner not active',
        () => pg.query(`UPDATE runner_client_bindings SET status = 'suspended'`),
      ],
      [
        'the client is not bound',
        'runner not active',
        () => pg.query(`DELETE FROM runner_client_bindings`),
      ],
    ])('refuses when %s', async (_, reason, arrange) => {
      await arrange();
      expect(await post()).toEqual(UNAUTHORIZED_CLIENT);
      expect(lastRefusal()).toMatchObject({ reason, outcome: 'not_enabled' });
      expect(await rows()).toEqual([]);
    });
  });

  it('refuses a wrong client secret as invalid_client, charged to the IP', async () => {
    const res = await post({ client_secret: 'not-the-secret' });
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('invalid_client');
    expect(h.counters.get('auth:rate-limit:oauth:token-exchange-ip:203.0.113.9')).toBe(1);
    expect(await rows()).toEqual([]);
  });

  it.each([
    ['without authorization_id', { authorization_id: undefined }],
    ['without authorization_handle', { authorization_handle: undefined }],
  ])('refuses a request %s as invalid_request', async (_, override) => {
    const res = await post(override);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_request');
  });

  describe('the per-client miss limit', () => {
    it('counts misses, and once full refuses every grant for the client, a valid pair too', async () => {
      for (let i = 0; i < 30; i++) {
        expect(await post({ authorization_handle: WRONG_HANDLE })).toEqual(INVALID_GRANT);
      }
      const res = await post();
      expect(res.status).toBe(429);
      expect(lastRefusal()).toMatchObject({ reason: 'miss limit reached' });
      expect(await rows()).toEqual([]);
    });

    it.each([
      ['there is no Redis', 'down'],
      ['Redis errors', 'throws'],
    ] as const)('refuses a valid pair when %s', async (_, mode) => {
      h.redisMode = mode;
      const res = await post();
      expect(res.status).toBe(503);
      expect(res.body.error).toBe('temporarily_unavailable');
      expect(await rows()).toEqual([]);
    });
  });

  it('refuses past the per-authorization token limit', async () => {
    for (let i = 0; i < 10; i++) expect((await post()).status).toBe(200);
    const res = await post();
    expect(res.status).toBe(429);
    expect(lastRefusal()).toMatchObject({ reason: 'authorization limit reached' });
  });

  it('never logs the handle or its hash', async () => {
    await post();
    await post({ authorization_handle: WRONG_HANDLE });
    await pg.query(`UPDATE runner_run_authorizations SET handle_hash = NULL`);
    await post();
    // Control: the audit events were captured.
    expect(h.axiom.length).toBeGreaterThanOrEqual(3);
    const logged = JSON.stringify(h.axiom);
    expect(logged).toContain(AUTHORIZATION);
    for (const secret of [HANDLE, HANDLE_HASH, WRONG_HANDLE]) expect(logged).not.toContain(secret);
  });

  it('is refused by the OAuth library as an unsupported grant if it ever reaches it', async () => {
    // As the token route hands a request to the library.
    const body = {
      grant_type: RUNNER_GRANT,
      client_id: RUNNER,
      client_secret: SECRET,
      authorization_id: AUTHORIZATION,
      authorization_handle: HANDLE,
    };
    const request = toOAuthRequest({
      method: 'POST',
      headers: new Headers({
        'content-type': 'application/x-www-form-urlencoded',
        'content-length': String(new URLSearchParams(body).toString().length),
      }),
      body,
    });
    await expect(oauthServer.token(request, newOAuthResponse())).rejects.toMatchObject({
      name: 'unsupported_grant_type',
    });
    expect(await rows()).toEqual([]);
  });
});
