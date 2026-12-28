import { globSync, readFileSync, statSync } from 'fs';
import path from 'path';
import type { NextApiRequest, NextApiResponse } from 'next';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import type * as CivitaiRedis from '@civitai/redis';
import type * as FliptClient from '~/server/flipt/client';
import { stripCodeComments } from '~/test-utils/strip-code-comments';

/**
 * The failed-API-key throttle at its hook points. The throttle is only as wide as the set of places
 * that authenticate an API key, so this file holds:
 *   (1) a LEDGER of every caller of the bearer lookup (`getSessionFromBearerToken`) and of the
 *       throttled lookup that wraps it (`authenticateRequestBearer`). It fails when either set GROWS
 *       (a new key-authentication site nobody routed through the throttle) or SHRINKS (a listed site
 *       moved, so its entry no longer describes anything).
 *   (2) behaviour through the real REST wrappers and the real tRPC context: under `enforce` a VALID
 *       key from a throttled source is answered 429 with Retry-After and never looked up; under
 *       `shadow` it is answered exactly as with the flag off.
 */

const h = vi.hoisted(() => {
  // The key hash's salt: the auth package reads it once, from the process environment.
  process.env.NEXTAUTH_SECRET = 'api-key-auth-throttle-hook-test-salt';
  return { variant: null as string | null };
});

// The key holder, as the auth package's shared session cache holds it: a live key resolves to this
// user without the hub.
const KEY_HOLDER = { id: 5200, username: 'key-holder', bannedAt: null };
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
      flag === actual.FLIPT_FEATURE_FLAGS.API_KEY_AUTH_THROTTLE && h.variant
        ? { match: true, variantKey: h.variant, segmentKeys: [], variantAttachment: null }
        : null,
  };
});
vi.mock('@civitai/next-axiom', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  withAxiom: (handler: unknown) => handler,
}));
vi.mock('~/server/prom/http-errors', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  instrumentApiResponse: () => undefined,
}));

const { AuthedEndpoint, PublicEndpoint } = await import('~/server/utils/endpoint-helpers');
const { getServerAuthSession } = await import('~/server/auth/get-server-auth-session');
const { createContext } = await import('~/server/createContext');
const { recordApiKeyAuthFailure } = await import('~/server/auth/api-key-auth-throttle');
const { rateLimitMetaOf } = await import('~/server/utils/rate-limit-error');

// ---------------------------------------------------------------------------------------------
// (1) The ledger
// ---------------------------------------------------------------------------------------------

const ROOT = path.resolve(__dirname, '../../../..');

function callers(pattern: RegExp): Record<string, number> {
  const files = globSync(['src/**/*.{ts,tsx}'], { cwd: ROOT })
    .map((f) => f.split(path.sep).join('/'))
    .filter((f) => !/\.test\.tsx?$/.test(f) && !f.includes('/__tests__/'))
    // A directory can match the pattern too (a route segment named `[id].ts`, say).
    .filter((f) => statSync(path.join(ROOT, f)).isFile());
  // A scan that read nothing would pass any ledger that expected nothing.
  expect(files.length).toBeGreaterThan(1000);
  const found: Record<string, number> = {};
  for (const file of files) {
    const n = [...stripCodeComments(readFileSync(path.join(ROOT, file), 'utf8')).matchAll(pattern)]
      .length;
    if (n) found[file] = n;
  }
  return found;
}

// Every caller of the lookup underneath. Only the throttle may call it with a request in hand.
const LOOKUP_CALLERS: Record<string, { count: number; why: string }> = {
  'src/server/auth/api-key-auth-throttle.ts': {
    count: 4,
    why:
      'authenticateRequestBearer: the throttled lookup itself, and an authenticated feed-go parity ' +
      "replay's lookup with no lastUsedAt write (feed-go-parity-replay-auth.ts)",
  },
  'src/server/registry-adapter/auth.live.ts': {
    count: 1,
    why:
      'the standalone registry adapter verifies OAuth access tokens for its own HTTP server, ' +
      'outside the Next.js request path; it holds no Next.js request to throttle',
  },
};

// Every request-bound API-key authentication: each now passes through the throttle.
const THROTTLED_CALLERS: Record<string, number> = {
  // getServerAuthSession: tRPC, /api/v1/*, /api/download/* and every other route resolving a session.
  'src/server/auth/get-server-auth-session.ts': 1,
  'src/pages/api/v1/blocks/dev-token.ts': 1,
  'src/pages/api/v1/blocks/submissions.ts': 1,
  'src/pages/api/v1/blocks/submit-version.ts': 1,
  'src/pages/api/v1/blocks/withdraw.ts': 1,
  'src/server/middleware/block-scope.middleware.ts': 1,
  'src/server/utils/moderator-endpoint.ts': 1,
  'src/server/services/blocks/app-sub-listing-catalog-auth.ts': 1,
  'src/server/services/blocks/offline-mint-admission.ts': 1,
  'src/server/services/download-link/download-link-minter.ts': 1,
};

describe('ledger: the places that authenticate an API key', () => {
  it('only the throttle (and the listed exception) calls the bearer lookup', () => {
    const found = callers(/\bgetSessionFromBearerToken\s*\(/g);
    const expected = Object.fromEntries(
      Object.entries(LOOKUP_CALLERS).map(([file, { count }]) => [file, count])
    );
    // The definition is a match too.
    expect(found).toEqual({ ...expected, 'src/server/auth/bearer-token.ts': 1 });
  });

  it('every request-bound key authentication goes through the throttle', () => {
    const found = callers(/\bauthenticateRequestBearer\s*\(/g);
    expect(found).toEqual({
      ...THROTTLED_CALLERS,
      // The definition.
      'src/server/auth/api-key-auth-throttle.ts': 1,
    });
  });
});

// ---------------------------------------------------------------------------------------------
// (2) The hook points
// ---------------------------------------------------------------------------------------------

// Fixture limits no default equals (30, 100, 600 s, 1800 s).
const IP_THRESHOLD = 3;
const COOLDOWN_SECONDS = 700;
const KEY = 'd'.repeat(32);
const CLIENT = '203.0.113.50';
const OTHER_CLIENT = '198.51.100.60';
const liveRow = {
  id: 52,
  userId: KEY_HOLDER.id,
  tokenScope: 1,
  lastUsedAt: new Date(),
  buzzLimit: null,
  clientId: null,
  type: 'User',
  expiresAt: null,
};

type Answer = {
  status: number;
  headers: Record<string, unknown>;
  body: unknown;
  handled: number | null;
};

/** One request through `route`, from `address`, with `headers` and `url`. */
async function call(
  route: (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>,
  {
    address = CLIENT,
    headers = {},
    url = '/api/v1/me',
  }: { address?: string; headers?: Record<string, string>; url?: string } = {}
): Promise<Answer> {
  const answer: Answer = { status: 200, headers: {}, body: undefined, handled: null };
  const res = {
    statusCode: 200,
    status(code: number) {
      answer.status = code;
      return res;
    },
    json(value: unknown) {
      answer.body = value;
      return res;
    },
    send(value: unknown) {
      answer.body = value;
      return res;
    },
    end: () => res,
    setHeader(name: string, value: unknown) {
      answer.headers[name.toLowerCase()] = value;
      return res;
    },
    getHeader: (name: string) => answer.headers[name.toLowerCase()],
    removeHeader: () => res,
    once: () => res,
    on: () => res,
    headersSent: false,
    writableEnded: false,
  } as unknown as NextApiResponse;
  const req = {
    method: 'GET',
    url,
    query: Object.fromEntries(new URL(url, 'https://civitai.test').searchParams),
    body: {},
    cookies: {},
    socket: {},
    headers: { 'cf-connecting-ip': address, 'cf-ray': 'test-ray', ...headers },
  } as unknown as NextApiRequest;
  await route(req, res);
  return answer;
}

const whoAmI = AuthedEndpoint(async (_req, res, user) => {
  res.status(200).json({ id: user.id });
}) as unknown as (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>;
const download = PublicEndpoint(async (req, res) => {
  const session = await getServerAuthSession({ req, res });
  res.status(200).json({ id: session?.user?.id ?? null });
}) as unknown as (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>;

const withKey = { authorization: `Bearer ${KEY}` };
const throttle = async (address = CLIENT) => {
  const req = { headers: { 'cf-connecting-ip': address, 'cf-ray': 'test-ray' }, socket: {} };
  for (let i = 0; i < IP_THRESHOLD; i++) await recordApiKeyAuthFailure(req);
};

beforeEach(() => {
  setEnv({
    API_KEY_AUTH_FAILURE_IP_THRESHOLD: IP_THRESHOLD,
    API_KEY_AUTH_FAILURE_NET_THRESHOLD: 11,
    API_KEY_AUTH_FAILURE_WINDOW_SECONDS: 300,
    API_KEY_AUTH_FAILURE_COOLDOWN_SECONDS: COOLDOWN_SECONDS,
  });
  installFakeCacheRedis();
  dbMock.dbWrite.apiKey.findFirst.mockReset();
  dbMock.dbWrite.apiKey.findFirst.mockResolvedValue(liveRow);
});

describe('REST: a valid key from a throttled source', () => {
  it('control: with the flag off, the key authenticates', async () => {
    h.variant = null;
    await throttle();
    expect(await call(whoAmI, { headers: withKey })).toMatchObject({
      status: 200,
      body: { id: KEY_HOLDER.id },
    });
  });

  it('enforce: 429 with Retry-After, the key never looked up and the handler never run', async () => {
    h.variant = 'enforce';
    await throttle();
    const answer = await call(whoAmI, { headers: withKey });
    expect(answer.status).toBe(429);
    expect(answer.headers['retry-after']).toBe(String(COOLDOWN_SECONDS));
    expect(answer.body).toMatchObject({
      message: 'Too many failed authentication attempts. Try again later.',
      rateLimit: { retryAfterSeconds: COOLDOWN_SECONDS },
    });
    expect(dbMock.dbWrite.apiKey.findFirst).not.toHaveBeenCalled();

    // The same key from another source authenticates.
    expect(await call(whoAmI, { address: OTHER_CLIENT, headers: withKey })).toMatchObject({
      status: 200,
      body: { id: KEY_HOLDER.id },
    });
  });

  it('enforce: a key in ?token= is refused the same way', async () => {
    h.variant = 'enforce';
    await throttle();
    const answer = await call(download, { url: `/api/download/models/1?token=${KEY}` });
    expect(answer.status).toBe(429);
    expect(answer.headers['retry-after']).toBe(String(COOLDOWN_SECONDS));
    expect(dbMock.dbWrite.apiKey.findFirst).not.toHaveBeenCalled();
  });

  it('enforce: a request without a key from the same source is not throttled', async () => {
    h.variant = 'enforce';
    await throttle();
    const answer = await call(download, { url: '/api/download/models/1' });
    expect(answer).toMatchObject({ status: 200, body: { id: null } });
  });

  it('shadow: answered exactly as with the flag off', async () => {
    h.variant = null;
    await throttle();
    const off = await call(whoAmI, { headers: withKey });
    h.variant = 'shadow';
    await throttle();
    const shadow = await call(whoAmI, { headers: withKey });
    expect(shadow).toEqual(off);
    expect(shadow).toMatchObject({ status: 200, body: { id: KEY_HOLDER.id } });
  });
});

describe('tRPC: a valid key from a throttled source', () => {
  const context = (address = CLIENT) =>
    createContext({
      req: {
        method: 'GET',
        url: '/api/trpc/user.getSettings',
        query: {},
        cookies: {},
        socket: {},
        headers: { ...withKey, 'cf-connecting-ip': address, 'cf-ray': 'test-ray' },
      } as unknown as NextApiRequest,
      res: {
        setHeader: () => undefined,
        getHeader: () => undefined,
        on: () => undefined,
        once: () => undefined,
      } as unknown as NextApiResponse,
    });

  it('enforce: the context refuses with TOO_MANY_REQUESTS and its retry time', async () => {
    h.variant = 'enforce';
    await throttle();
    const error = await context().then(
      () => null,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(TRPCError);
    expect((error as TRPCError).code).toBe('TOO_MANY_REQUESTS');
    expect(rateLimitMetaOf(error)?.retryAfterSeconds).toBe(COOLDOWN_SECONDS);
    expect(dbMock.dbWrite.apiKey.findFirst).not.toHaveBeenCalled();
  });

  it('shadow: the context authenticates the key', async () => {
    h.variant = 'shadow';
    await throttle();
    const ctx = await context();
    expect(ctx.user?.id).toBe(KEY_HOLDER.id);
  });
});
