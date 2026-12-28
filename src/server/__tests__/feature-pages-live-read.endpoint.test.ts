import type * as CivitaiAuth from '@civitai/auth';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { envMock } from '~/__tests__/mocks/env.mock';
import '~/__tests__/mocks/logging.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import type * as ClickhouseModule from '~/server/clickhouse/client';
import {
  connKey,
  sendStream,
  signedCount,
  startRelay,
  viewAnswer,
} from '~/server/services/feature-pages/__tests__/conn-relay';
import { CONN_SCHEMAS, CONN_VIEWS } from '~/server/services/feature-pages/live-read';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { ApiKeyType } from '~/shared/utils/prisma/enums';

// /api/mod/feature-pages/live-read through the real front door (defineModeratorEndpoint) and the
// real bearer-key path. The route returns raw, unverified relay entities, so only a moderator may
// reach the relay at all. The auth hub (the user a key names) is the one stub.

// TEST-ONLY salt for API-key hashing, set before the auth package first reads its env.
vi.hoisted(() => vi.stubEnv('NEXTAUTH_SECRET', 'test-only-salt-for-key-hashing'));

const h = vi.hoisted(() => ({ user: null as null | Record<string, unknown> }));
vi.mock('@civitai/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof CivitaiAuth>();
  return {
    ...actual,
    createSessionClient: () =>
      new Proxy(
        { getSessionUserById: async () => h.user },
        {
          get: (target, key) =>
            key in target ? target[key as 'getSessionUserById'] : vi.fn(async () => null),
        }
      ),
  };
});

vi.mock('~/server/clickhouse/client', async (importOriginal) => ({
  ...(await importOriginal<typeof ClickhouseModule>()),
  Tracker: class {
    retoolAudit = vi.fn();
  },
}));

const route = (await import('~/server/api-routes/mod/feature-pages/live-read')).default;
const SUBJECT = 'urn:data.civitai.com:feature-pages/features/dark-mode';
const MOD = { id: 4207, isModerator: true, bannedAt: null, permissions: [] };
const key = connKey();

async function call(query: Record<string, string> = { subject: SUBJECT }) {
  const req = {
    method: 'GET',
    query,
    headers: { authorization: 'Bearer test-only-moderator-key' },
    body: {},
    cookies: {},
  };
  let status = 200;
  let payload: unknown;
  const res = {
    status(code: number) {
      status = code;
      return res;
    },
    json(data: unknown) {
      payload = data;
      return res;
    },
    setHeader: vi.fn(),
    getHeader: vi.fn(),
    end: () => res,
  };
  await route(req as never, res as never);
  return { status, body: payload as Record<string, unknown> };
}

let relay: Awaited<ReturnType<typeof startRelay>>;
beforeEach(async () => {
  vi.clearAllMocks();
  h.user = { ...MOD };
  dbMock.dbWrite.apiKey.findFirst.mockResolvedValue({
    id: 31,
    userId: MOD.id,
    tokenScope: Number(TokenScope.Full),
    tokenScopeWide: null,
    lastUsedAt: new Date(),
    buzzLimit: null,
    clientId: null,
    type: ApiKeyType.User,
    expiresAt: null,
  });
  redisMock.sysRedis.multi.mockImplementation(() => ({
    set: vi.fn().mockReturnThis(),
    incr: vi.fn().mockReturnThis(),
    exec: vi.fn().mockResolvedValue(['OK', 1]),
  }));
  redisMock.sysRedis.ttl.mockResolvedValue(60);
  relay = await startRelay((q, res) =>
    sendStream(
      res,
      q.get('view')
        ? viewAnswer([signedCount(key, SUBJECT, 2)])
        : viewAnswer(
            [CONN_VIEWS.list, CONN_VIEWS.count].map((urn) => ({
              urn,
              schemas: [CONN_SCHEMAS.view],
              rev: '1',
              body: {},
            }))
          )
    )
  );
  envMock.set({ FEATURE_PAGES_CONN_URL: relay.url, FEATURE_PAGES_CONN_KEYS: [key.x] });
});
afterEach(() => relay.close());

describe('/api/mod/feature-pages/live-read', () => {
  it('answers a moderator with the serving verdict (the control)', async () => {
    const { status, body } = await call();
    expect(status).toBe(200);
    expect(body).toMatchObject({ verdict: 'serving' });
  });

  it.each([
    ['a non-moderator', { isModerator: false, bannedAt: null }],
    ['a banned moderator', { isModerator: true, bannedAt: new Date() }],
  ])('refuses %s, asking the relay nothing', async (_, who) => {
    h.user = { ...MOD, ...who };
    const { status } = await call();
    expect([401, 403]).toContain(status);
    expect(relay.seen).toHaveLength(0);
  });

  it('answers a verdict other than serving as a 503 whose body parses back to it', async () => {
    envMock.set({ FEATURE_PAGES_CONN_KEYS: undefined });
    const { status, body } = await call();
    expect(status).toBe(503);
    const verdict = JSON.parse(String(body.error ?? body.message ?? JSON.stringify(body)));
    expect(verdict).toMatchObject({ verdict: 'not_configured' });
    expect(relay.seen).toHaveLength(0);
  });
});
