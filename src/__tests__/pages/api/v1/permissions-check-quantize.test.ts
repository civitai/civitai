import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import type * as CommonService from '~/server/services/common.service';
import type * as FliptClient from '~/server/flipt/client';
import { QUANTS_SUBMIT_BUCKET } from '~/shared/constants/quant-studio.constants';

// claimRateLimitAttempt admits everything under isTest; the cap below needs it to count.
vi.mock('~/env/other', () => ({ isDev: false, isProd: true, isTest: false, isPreview: false }));
vi.mock('~/server/redis/fail-open-log', () => ({ logSysRedisFailOpen: vi.fn() }));

const { getSessionUserById, flagOn, mockHasEntityAccess, downloadVersions } = vi.hoisted(() => ({
  getSessionUserById: vi.fn(),
  flagOn: vi.fn<(userId: string) => boolean | undefined>(),
  mockHasEntityAccess: vi.fn(),
  downloadVersions: new Map<number, Record<string, unknown>>(),
}));

// Flipt is a network service: only the per-user evaluation is answered here.
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  ensureFliptInitialized: async () => undefined,
  isFliptSync: (flag: string, entityId: string) =>
    flag === 'quantStudio' ? flagOn(entityId) : undefined,
}));
vi.mock('~/server/utils/endpoint-helpers', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  PublicEndpoint: (handler: unknown) => handler,
}));
vi.mock('~/server/services/common.service', async (importOriginal) => ({
  ...(await importOriginal<typeof CommonService>()),
  hasEntityAccess: mockHasEntityAccess,
}));
vi.mock('~/server/auth/session-client', () => ({ sessionClient: { getSessionUserById } }));
// The download rule's version read, answered from `downloadVersions`; every other Kysely read is empty.
vi.mock('~/server/db/kyselyDb.lazy', async () => {
  const { pgliteKysely } = await import('~/__tests__/pglite-kysely');
  const kyselyRead = pgliteKysely(
    () =>
      ({
        query: async (sql: string, params: unknown[]) => {
          const row = /from "ModelVersion"/i.test(sql)
            ? params.map((p) => downloadVersions.get(Number(p))).find(Boolean)
            : undefined;
          return { rows: row ? [row] : [], affectedRows: 0 };
        },
      } as never)
  );
  return { loadKyselyDb: async () => ({ kyselyRead, kyselyWrite: kyselyRead }) };
});

import permissionsHandler from '~/pages/api/v1/permissions/check';
import { resetUsageLimitConfigCache } from '~/server/services/usage-limit-config.service';

const ORCHESTRATOR = 'orchestrator-test-token';
const PUBLIC = 100;
const GENERATION_ONLY = 101;
const FLAGGED = 7;
const UNFLAGGED = 8;
const DAILY_CAP = 10; // quants.daily base for a free account with no Creator Score

const versionRow = (id: number, usageControl: string) => ({
  id,
  status: 'Published',
  modelId: 10,
  modelName: 'm',
  modelType: 'Checkpoint',
  modelPublishedAt: new Date(),
  modelStatus: 'Published',
  modelUserId: 999,
  modelMode: null,
  modelNsfw: false,
  modelAvailability: 'Public',
  modelPoi: false,
  name: 'v1',
  trainedWords: [],
  createdAt: new Date(),
  requireAuth: false,
  usageControl,
  baseModel: 'SDXL 1.0',
  flags: 0,
});

let lastRes: { status: ReturnType<typeof vi.fn>; setHeader: ReturnType<typeof vi.fn> };
async function ask({
  authorization = `Bearer ${ORCHESTRATOR}`,
  ids = String(PUBLIC),
  userId = FLAGGED,
  submit = false,
}: { authorization?: string | null; ids?: string; userId?: number; submit?: boolean } = {}) {
  const req = {
    method: 'GET',
    headers: authorization ? { authorization } : {},
    cookies: {},
    query: {
      entityIds: ids,
      userId: String(userId),
      permission: 'Quantize',
      ...(submit ? { submit: '1' } : {}),
    },
  };
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
    setHeader: vi.fn(),
    getHeader: vi.fn(),
  };
  await permissionsHandler(req as never, res as never);
  lastRes = res;
  return res.json.mock.calls.at(-1)?.[0];
}
const cacheHeader = () =>
  lastRes.setHeader.mock.calls.filter(([name]) => name === 'Cache-Control').at(-1)?.[1];

/** The submit bucket for the flagged user, holding `used` attempts from the last minute. */
const hGet = redisMock.redis.packed.hGet;
function submitsToday(used: number) {
  const at = Date.now() - 60_000;
  hGet.mockImplementation((async (key: string, field: string) =>
    key.endsWith(`:${QUANTS_SUBMIT_BUCKET}`) && field === `user:${FLAGGED}`
      ? Array.from({ length: used }, () => at)
      : null) as never);
}
const claims = () =>
  redisMock.redis.eval.mock.calls.filter(([, opts]) =>
    (opts as { keys: string[] }).keys[0].endsWith(`:${QUANTS_SUBMIT_BUCKET}`)
  ).length;

beforeEach(() => {
  vi.clearAllMocks();
  installFakeCacheRedis();
  resetUsageLimitConfigCache();
  setEnv({ ORCHESTRATOR_SERVICE_TOKEN: ORCHESTRATOR, UNAUTHENTICATED_DOWNLOAD: true });
  getSessionUserById.mockImplementation(async (id: number) => ({
    id,
    username: `u${id}`,
    roles: [],
    tier: 'free',
    createdAt: new Date(2020, 0, 1),
  }));
  flagOn.mockImplementation((id) => id === String(FLAGGED));
  dbMock.dbRead.keyValue.findUnique.mockResolvedValue(null as never);
  dbMock.dbWrite.entityAccess.findUnique.mockResolvedValue(null as never);
  dbMock.dbWrite.apiKey.findFirst.mockResolvedValue(null as never);
  mockHasEntityAccess.mockImplementation(async ({ entityIds }: { entityIds: number[] }) =>
    entityIds.map((entityId) => ({ entityId, hasAccess: true, permissions: 0 }))
  );
  downloadVersions.clear();
  downloadVersions.set(PUBLIC, versionRow(PUBLIC, 'Download'));
  downloadVersions.set(GENERATION_ONLY, versionRow(GENERATION_ONLY, 'Generation'));
  submitsToday(0);
  // The atomic claim script: admitted (its full count check is the read above).
  redisMock.redis.eval.mockResolvedValue([1] as never);
});

describe('GET /api/v1/permissions/check?permission=Quantize', () => {
  it('answers a flagged user per version by the download rule, never stored', async () => {
    expect(await ask({ ids: `${PUBLIC},${GENERATION_ONLY}` })).toEqual({
      [PUBLIC]: true,
      [GENERATION_ONLY]: false,
    });
    expect(cacheHeader()).toBe('private, no-store');
  });

  it('answers no for a user the Quant Studio flag is off for', async () => {
    expect(await ask({ userId: UNFLAGGED })).toEqual({ [PUBLIC]: false });
  });

  it('answers no to a caller not allowed to ask about the user', async () => {
    expect(await ask({ authorization: null })).toEqual({ [PUBLIC]: false });
  });

  it('answers no for a user on the download blocklist', async () => {
    dbMock.dbRead.keyValue.findUnique.mockImplementation((async (args: {
      where: { key: string };
    }) => (args.where.key === 'user-blacklist' ? { value: `1,${FLAGGED}` } : null)) as never);

    expect(await ask()).toEqual({ [PUBLIC]: false });
  });

  it('counts a submit toward quants.daily; a read does not', async () => {
    expect(await ask()).toEqual({ [PUBLIC]: true });
    expect(claims()).toBe(0);

    expect(await ask({ submit: true })).toEqual({ [PUBLIC]: true });
    expect(claims()).toBe(1);
  });

  it('answers a submit no at the daily cap, and a read still yes', async () => {
    submitsToday(DAILY_CAP);

    expect(await ask({ submit: true })).toEqual({ [PUBLIC]: false });
    expect(await ask()).toEqual({ [PUBLIC]: true });
  });

  it('does not count a refused submit', async () => {
    expect(await ask({ submit: true, ids: String(GENERATION_ONLY) })).toEqual({
      [GENERATION_ONLY]: false,
    });
    expect(claims()).toBe(0);
  });

  it('takes submit only with one version', async () => {
    await ask({ submit: true, ids: `${PUBLIC},${GENERATION_ONLY}` });
    expect(lastRes.status).toHaveBeenCalledWith(400);
  });
});
