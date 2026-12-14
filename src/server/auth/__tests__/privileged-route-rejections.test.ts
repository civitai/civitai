import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { CLIENT_WINDOW_SECONDS } from '~/server/auth/client-address-window';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * The privileged-route refusal signal: the guards record each 401/403 they issue against the client
 * address, and a personal API key authenticating from an address with enough refusals in the window
 * is counted and logged once per address and key. The cache cluster is the fake store with expiry;
 * the counter is the real prom-client counter; the guards are the real wrappers.
 */

vi.mock('@civitai/next-axiom', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  withAxiom: (handler: unknown) => handler,
}));
vi.mock('~/server/prom/http-errors', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  instrumentApiResponse: () => undefined,
}));

const {
  AdminTokenEndpoint,
  HeaderTokenSecuredEndpoint,
  JobEndpoint,
  ModEndpoint,
  PartnerEndpoint,
  WebhookEndpoint,
} = await import('~/server/utils/endpoint-helpers');
const { defineModeratorEndpoint } = await import('~/server/utils/moderator-endpoint');
const { checkApiKeyFromRejectedClient, recordPrivilegedRouteRejection } = await import(
  '~/server/auth/privileged-route-rejections'
);
const { router, moderatorProcedure } = await import('~/server/trpc');
const { apiKeyUsedByRejectedClientCounter } = await import(
  '~/server/prom/api-key-client-signals.metrics'
);

// A fixture threshold, set explicitly: the deployed value is configured outside this repo, and the
// code has no default to fall back on.
const THRESHOLD = 7;
const LOG_NAME = 'api-key-used-by-rejected-client';
const JOB_TOKEN = 'j'.repeat(40);
const WEBHOOK_TOKEN = 'w'.repeat(40);
const ADMIN_TOKEN = 'a'.repeat(40);
const HEADER_TOKEN = 'h'.repeat(40);

// Documentation-range addresses; ids pairwise distinct.
const CLIENT = '203.0.113.9';
const OTHER_CLIENT = '198.51.100.41';
const KEY = { userId: 501, apiKeyId: 9501 };
const OTHER_KEY = { userId: 502, apiKeyId: 9502 };

type Endpoint = (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>;
const inner = vi.fn(async () => undefined);
const guards: Record<string, Endpoint> = {
  JobEndpoint: JobEndpoint(inner) as unknown as Endpoint,
  WebhookEndpoint: WebhookEndpoint(inner) as unknown as Endpoint,
  defineModeratorEndpoint: defineModeratorEndpoint('test.rejection-signal', {
    method: 'POST',
    summary: 'test',
    handler: async () => ({ ok: true }),
  } as never) as unknown as Endpoint,
  ModEndpoint: ModEndpoint(inner as never, ['POST']) as unknown as Endpoint,
  HeaderTokenSecuredEndpoint: HeaderTokenSecuredEndpoint(
    () => HEADER_TOKEN,
    inner
  ) as unknown as Endpoint,
  AdminTokenEndpoint: AdminTokenEndpoint('SESSION_RESET_TOKEN', inner, {
    audit: 'test.rejection-signal',
  }) as unknown as Endpoint,
  PartnerEndpoint: PartnerEndpoint(inner as never, ['POST']) as unknown as Endpoint,
};

/** One call with a wrong (or no) credential; answers the status and body the guard sent. */
async function refuse(guard: string, address = CLIENT) {
  let status = 200;
  let body: unknown;
  const res = {
    status(code: number) {
      status = code;
      return res;
    },
    json(value: unknown) {
      body = value;
      return res;
    },
    setHeader: () => res,
    getHeader: () => undefined,
    once: () => res,
    on: () => res,
    headersSent: false,
    writableEnded: false,
  } as unknown as NextApiResponse;
  const req = {
    method: 'POST',
    url: '/api/internal/test',
    query: {},
    body: {},
    cookies: {},
    socket: {},
    headers: {
      'x-webhook-token': 'wrong-token',
      'cf-connecting-ip': address,
      'cf-ray': 'test-ray',
    },
  };
  await guards[guard](req as unknown as NextApiRequest, res);
  return { status, body };
}

const fromAddress = (address: string) =>
  ({ headers: { 'cf-connecting-ip': address, 'cf-ray': 'test-ray' }, socket: {} } as unknown);
const counterValue = async () =>
  (await apiKeyUsedByRejectedClientCounter.get()).values.reduce((sum, v) => sum + v.value, 0);
const signalLogs = () =>
  loggingMock.logToAxiom.mock.calls
    .map((call: unknown[]) => call[0] as Record<string, unknown>)
    .filter((payload: Record<string, unknown>) => payload?.name === LOG_NAME);
const rejectionCount = (address = CLIENT) => {
  const entry = [...store.keys()].find(
    (k) => k.startsWith('caches:privileged-route-rejections:') && k.endsWith(`:${address}`)
  );
  return entry ? Number(store.peek(entry)) : 0;
};
/** The guard does not await the recording; let its MULTI settle. */
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

let store: ReturnType<typeof installFakeCacheRedis>;
let before: number;

beforeEach(async () => {
  vi.clearAllMocks();
  setEnv({
    JOB_TOKEN,
    WEBHOOK_TOKEN,
    SESSION_RESET_TOKEN: ADMIN_TOKEN,
    API_KEY_REJECTED_CLIENT_THRESHOLD: THRESHOLD,
  });
  store = installFakeCacheRedis();
  before = await counterValue();
});

describe('the privileged-route guards record their refusals', () => {
  it.each(Object.keys(guards))('%s counts a refusal against the client address', async (guard) => {
    const first = await refuse(guard);
    expect([401, 403]).toContain(first.status);
    await refuse(guard);
    await refuse(guard, OTHER_CLIENT);
    await settle();

    expect(rejectionCount()).toBe(2);
    expect(rejectionCount(OTHER_CLIENT)).toBe(1);
    expect(inner).not.toHaveBeenCalled();
  });

  it('counts refusals from different guards together', async () => {
    const mixed = ['JobEndpoint', 'WebhookEndpoint', 'defineModeratorEndpoint'];
    for (const guard of mixed) await refuse(guard);
    await settle();
    expect(rejectionCount()).toBe(mixed.length);
  });

  it.each(Object.keys(guards))(
    '%s answers exactly the same when the cache cluster fails',
    async (guard) => {
      const healthy = await refuse(guard);
      redisMock.redis.multi.mockImplementation(() => {
        throw new Error('client closed');
      });
      const failing = await refuse(guard);
      await settle();
      expect(failing).toEqual(healthy);
      expect(redisMock.redis.multi).toHaveBeenCalled();
      expect(inner).not.toHaveBeenCalled();
    }
  );
});

describe('checkApiKeyFromRejectedClient', () => {
  const rejectTimes = async (n: number, address = CLIENT) => {
    for (let i = 0; i < n; i++) await refuse(i % 2 ? 'WebhookEndpoint' : 'JobEndpoint', address);
    await settle();
  };

  it('does not count or log below the threshold', async () => {
    await rejectTimes(THRESHOLD - 1);
    expect(rejectionCount()).toBe(THRESHOLD - 1);

    await checkApiKeyFromRejectedClient(fromAddress(CLIENT), KEY);
    expect((await counterValue()) - before).toBe(0);
    expect(signalLogs()).toHaveLength(0);
  });

  it('counts and logs once per address and key at the threshold', async () => {
    await rejectTimes(THRESHOLD);

    await checkApiKeyFromRejectedClient(fromAddress(CLIENT), KEY);
    expect((await counterValue()) - before).toBe(1);
    expect(signalLogs()).toEqual([
      {
        type: 'warning',
        name: LOG_NAME,
        payload: {
          clientIp: CLIENT,
          userId: KEY.userId,
          apiKeyId: KEY.apiKeyId,
          rejections: THRESHOLD,
          threshold: THRESHOLD,
          windowSeconds: CLIENT_WINDOW_SECONDS,
        },
      },
    ]);

    // The same key again: nothing more. Another key from the same address: once more.
    await checkApiKeyFromRejectedClient(fromAddress(CLIENT), KEY);
    expect((await counterValue()) - before).toBe(1);
    await checkApiKeyFromRejectedClient(fromAddress(CLIENT), OTHER_KEY);
    expect((await counterValue()) - before).toBe(2);
    expect(signalLogs()).toHaveLength(2);
    // An address with no refusals: nothing.
    await checkApiKeyFromRejectedClient(fromAddress(OTHER_CLIENT), KEY);
    expect((await counterValue()) - before).toBe(2);
  });

  it('resolves without throwing when the cache cluster fails', async () => {
    redisMock.redis.get.mockRejectedValue(new Error('connection lost'));
    await expect(checkApiKeyFromRejectedClient(fromAddress(CLIENT), KEY)).resolves.toBeUndefined();
    expect(redisMock.redis.get).toHaveBeenCalledTimes(1);
    expect((await counterValue()) - before).toBe(0);
  });
});

describe('the tRPC moderator middleware records its refusals', () => {
  const modRouter = router({ probe: moderatorProcedure.query(() => 'served') });
  const ctx = (user: unknown, req: unknown) =>
    ({
      user,
      req,
      res: { setHeader: () => undefined },
      acceptableOrigin: true,
      apiKeyId: null,
      tokenScope: TokenScope.Full,
      cache: { edgeTTL: 0 },
      features: {},
    } as never);
  const req = (address: string) => ({
    headers: { 'cf-connecting-ip': address, 'cf-ray': 'test-ray' },
    socket: {},
  });

  const nonMod = { id: 601, isModerator: false, onboarding: 0x1f };

  it.each([
    ['not a moderator', nonMod, {}],
    [
      'an impersonated moderator',
      { id: 603, isModerator: true, onboarding: 0x1f },
      { impersonatedBy: 9 },
    ],
  ])('counts a 403 for %s', async (_, user, extra) => {
    const caller = modRouter.createCaller({
      ...(ctx(user, req(CLIENT)) as object),
      ...extra,
    } as never);
    await expect(caller.probe()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await settle();
    expect(rejectionCount()).toBe(1);
  });

  // A signed-out caller is refused by the sign-in middleware before this one runs; that refusal is
  // not a moderator-route refusal and is not counted.
  it('does not count the sign-in refusal that precedes it', async () => {
    await expect(modRouter.createCaller(ctx(undefined, req(CLIENT))).probe()).rejects.toMatchObject(
      {
        code: 'UNAUTHORIZED',
      }
    );
    await settle();
    expect(rejectionCount()).toBe(0);
  });

  it('counts nothing for a moderator it serves, or for a caller with no request', async () => {
    const mod = { id: 602, isModerator: true, onboarding: 0x1f };
    await expect(modRouter.createCaller(ctx(mod, req(CLIENT))).probe()).resolves.toBe('served');
    await expect(modRouter.createCaller(ctx(nonMod, undefined)).probe()).rejects.toThrow();
    await settle();
    expect(rejectionCount()).toBe(0);
    expect(store.size).toBe(0);
    // Skipped, not attempted and failed: no address is no error.
    expect(
      loggingMock.logToAxiom.mock.calls.filter(
        (call: unknown[]) =>
          (call[0] as Record<string, unknown>)?.name === 'privileged-route-rejections'
      )
    ).toHaveLength(0);
  });

  it('refuses exactly the same when the cache cluster fails', async () => {
    const healthy = await modRouter
      .createCaller(ctx(nonMod, req(CLIENT)))
      .probe()
      .catch((e: { code: string; message: string }) => [e.code, e.message]);
    redisMock.redis.multi.mockImplementation(() => {
      throw new Error('client closed');
    });
    const failing = await modRouter
      .createCaller(ctx(nonMod, req(CLIENT)))
      .probe()
      .catch((e: { code: string; message: string }) => [e.code, e.message]);
    await settle();
    expect(failing).toEqual(healthy);
    expect(healthy[0]).toBe('FORBIDDEN');
    expect(redisMock.redis.multi).toHaveBeenCalled();
  });
});

describe('which refusals count', () => {
  it('counts a 401 and a 403, and no other status', async () => {
    for (const status of [400, 404, 405, 429, 500, 503])
      recordPrivilegedRouteRejection(fromAddress(CLIENT), status);
    await settle();
    expect(rejectionCount()).toBe(0);

    recordPrivilegedRouteRejection(fromAddress(CLIENT), 401);
    recordPrivilegedRouteRejection(fromAddress(CLIENT), 403);
    await settle();
    expect(rejectionCount()).toBe(2);
  });

  it('counts none from a request whose address is not edge-attested', async () => {
    recordPrivilegedRouteRejection(
      { headers: { 'cf-connecting-ip': OTHER_CLIENT }, socket: {} },
      401
    );
    recordPrivilegedRouteRejection({ headers: {}, socket: { remoteAddress: OTHER_CLIENT } }, 401);
    await settle();
    expect(store.size).toBe(0);
  });
});

describe('with API_KEY_REJECTED_CLIENT_THRESHOLD unset', () => {
  it('records no refusal and checks no key: no Redis call', async () => {
    setEnv({ API_KEY_REJECTED_CLIENT_THRESHOLD: undefined });
    const refused = await refuse('JobEndpoint');
    expect(refused.status).toBe(401);
    recordPrivilegedRouteRejection(fromAddress(CLIENT), 403);
    await checkApiKeyFromRejectedClient(fromAddress(CLIENT), KEY);
    await settle();

    expect(redisMock.redis.multi).not.toHaveBeenCalled();
    expect(redisMock.redis.get).not.toHaveBeenCalled();
    expect(redisMock.redis.set).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
  });
});
