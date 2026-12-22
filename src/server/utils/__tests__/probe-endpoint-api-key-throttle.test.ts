import type { NextApiRequest, NextApiResponse } from 'next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import '~/__tests__/mocks/logging.mock';
import '~/__tests__/mocks/redis.mock';
import type * as CivitaiAuth from '@civitai/auth';
import type * as FliptClient from '~/server/flipt/client';

/**
 * The failed-API-key throttle's 429 gate runs in `withApiMetrics`, before any token-secured wrapper
 * reads its token. A health probe (or a webhook, job or internal service caller) sending its
 * configured token as a Bearer from an address that an unrelated client got throttled must still
 * reach the handler: the probe reports the site down otherwise. Real wrappers, routes and throttle;
 * the boundaries are the flag, the auth package's env and the fake cache store.
 */

// AUTH_INTERNAL_TOKEN is read from the auth package's env, which memoizes; answered from here.
const authEnv = vi.hoisted(() => ({ internalToken: undefined as string | undefined }));
vi.mock('@civitai/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof CivitaiAuth>();
  return {
    ...actual,
    loadAuthEnv: () => ({ ...actual.loadAuthEnv(), AUTH_INTERNAL_TOKEN: authEnv.internalToken }),
  };
});

const mode = vi.hoisted(() => ({ variant: null as string | null }));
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
vi.mock('@civitai/next-axiom', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  withAxiom: (handler: unknown) => handler,
}));
vi.mock('~/server/prom/http-errors', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  instrumentApiResponse: () => undefined,
}));

const { JobEndpoint, ProbeEndpoint, WebhookEndpoint } = await import(
  '~/server/utils/endpoint-helpers'
);
// The real route: it reads AUTH_INTERNAL_TOKEN per request and answers 405 to anything but POST.
const emailEventsRoute = (await import('~/pages/api/internal/email-events'))
  .default as unknown as Handler;
const { recordApiKeyAuthFailure } = await import('~/server/auth/api-key-auth-throttle');

// Fixture limits no default equals (30, 100, 600 s, 1800 s).
const IP_THRESHOLD = 4;
const COOLDOWN_SECONDS = 800;
// Documentation-range addresses.
const SHARED_EGRESS = '203.0.113.77';
const OTHER = '198.51.100.12';

// API-key shaped (no `:` or `.`) and pairwise distinct.
const PROBE = `probe9${'k'.repeat(34)}`;
const WEBHOOK = `hook9${'h'.repeat(35)}`;
const SCOPED = `scoped9${'u'.repeat(33)}`;
const JOB = `job9${'b'.repeat(36)}`;
const INTERNAL = `internal9${'i'.repeat(31)}`;

type Handler = (req: NextApiRequest, res: NextApiResponse) => Promise<void>;

async function call(
  endpoint: Handler,
  address: string,
  bearer: string | undefined,
  url = '/api/health'
) {
  const res = {
    statusCode: 200,
    headersSent: false,
    headers: {} as Record<string, string>,
    setHeader(name: string, value: string) {
      res.headers[name.toLowerCase()] = value;
      return res;
    },
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json() {
      res.headersSent = true;
      return res;
    },
  };
  const req = {
    method: 'GET',
    url,
    query: Object.fromEntries(new URL(url, 'http://localhost').searchParams),
    headers: {
      'cf-connecting-ip': address,
      'cf-ray': 'test-ray',
      ...(bearer !== undefined && { authorization: `Bearer ${bearer}` }),
    },
    socket: {},
  };
  await endpoint(req as unknown as NextApiRequest, res as unknown as NextApiResponse);
  return res;
}

const ok = vi.fn(async (_req: NextApiRequest, res: NextApiResponse) => {
  res.status(200).json({ status: 'ok' });
});
const healthRoute = ProbeEndpoint(ok) as unknown as Handler;
const webhookRoute = WebhookEndpoint(ok) as unknown as Handler;
const scopedRoute = WebhookEndpoint(ok, { scopes: ['user-lookup'] }) as unknown as Handler;
// JobEndpoint reads JOB_TOKEN when it wraps the handler, so the route is built after the fixture env.
const jobRoute: Handler = (req, res) => (JobEndpoint(ok) as unknown as Handler)(req, res);

const NOW = Date.UTC(2026, 0, 7, 9, 0, 0);

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  mode.variant = 'enforce';
  setEnv({
    API_KEY_AUTH_FAILURE_IP_THRESHOLD: IP_THRESHOLD,
    API_KEY_AUTH_FAILURE_COOLDOWN_SECONDS: COOLDOWN_SECONDS,
    PROBE_TOKEN: PROBE,
    WEBHOOK_TOKEN: WEBHOOK,
    WEBHOOK_TOKEN_PREVIOUS: undefined,
    WEBHOOK_TOKEN_SCOPE_USER_LOOKUP: SCOPED,
    JOB_TOKEN: JOB,
  });
  authEnv.internalToken = INTERNAL;
  installFakeCacheRedis();
  ok.mockClear();
  // An unrelated client behind the shared egress address keeps presenting a dead key.
  for (let i = 0; i < IP_THRESHOLD; i++)
    await recordApiKeyAuthFailure({
      headers: { 'cf-connecting-ip': SHARED_EGRESS, 'cf-ray': 'test-ray' },
      socket: {},
    });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('a source in cooldown for failed API keys', () => {
  it('refuses an API key with 429 and Retry-After before the wrapper reads its token', async () => {
    const res = await call(healthRoute, SHARED_EGRESS, 'z'.repeat(40));
    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe(String(COOLDOWN_SECONDS));
    expect(ok).not.toHaveBeenCalled();
    // Control: the same wrong token from an address that is not throttled is the wrapper's 401.
    expect((await call(healthRoute, OTHER, 'z'.repeat(40))).statusCode).toBe(401);
  });

  it('serves a health probe sending PROBE_TOKEN as a Bearer', async () => {
    expect((await call(healthRoute, SHARED_EGRESS, PROBE)).statusCode).toBe(200);
    expect(ok).toHaveBeenCalledTimes(1);
  });

  it('serves a webhook sending WEBHOOK_TOKEN or a scoped token as a Bearer', async () => {
    expect((await call(webhookRoute, SHARED_EGRESS, WEBHOOK)).statusCode).toBe(200);
    expect((await call(scopedRoute, SHARED_EGRESS, SCOPED)).statusCode).toBe(200);
    expect(ok).toHaveBeenCalledTimes(2);
  });

  it('serves a job caller sending JOB_TOKEN as a Bearer or in ?token=', async () => {
    expect((await call(jobRoute, SHARED_EGRESS, JOB)).statusCode).toBe(200);
    const query = `/api/internal/get-jobs?token=${JOB}`;
    expect((await call(jobRoute, SHARED_EGRESS, undefined, query)).statusCode).toBe(200);
    expect(ok).toHaveBeenCalledTimes(2);
  });

  it('lets an internal service sending AUTH_INTERNAL_TOKEN as a Bearer reach the route', async () => {
    // 405: past the throttle and the token check, the route's own method check answers.
    const url = '/api/internal/email-events';
    expect((await call(emailEventsRoute, SHARED_EGRESS, INTERNAL, url)).statusCode).toBe(405);
    // Control: a wrong token from an address that is not throttled is the wrapper's 401.
    expect((await call(emailEventsRoute, OTHER, 'z'.repeat(40), url)).statusCode).toBe(401);
  });

  it.each([
    ['JOB_TOKEN', JOB, (): void => setEnv({ JOB_TOKEN: '  ' })],
    ['AUTH_INTERNAL_TOKEN', INTERNAL, (): void => void (authEnv.internalToken = '  ')],
  ] as const)(
    'refuses the %s value with 429 while that token is blank',
    async (_n, token, blank) => {
      blank();
      expect((await call(jobRoute, SHARED_EGRESS, token)).statusCode).toBe(429);
      expect(ok).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['PROBE_TOKEN', PROBE, healthRoute],
    ['WEBHOOK_TOKEN', WEBHOOK, webhookRoute],
    ['the scoped token', SCOPED, scopedRoute],
    ['JOB_TOKEN', JOB, jobRoute],
    ['AUTH_INTERNAL_TOKEN', INTERNAL, emailEventsRoute],
  ] as const)('refuses a value one edit away from %s with 429', async (_name, token, route) => {
    for (const value of [
      token.slice(0, -1),
      token.slice(1),
      `${token}x`,
      `${token.slice(0, 20)}Q${token.slice(21)}`,
    ])
      expect((await call(route, SHARED_EGRESS, value)).statusCode, value).toBe(429);
    expect(ok).not.toHaveBeenCalled();
  });
});
