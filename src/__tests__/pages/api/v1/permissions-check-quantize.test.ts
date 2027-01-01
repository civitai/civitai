import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import type * as FliptClient from '~/server/flipt/client';
import {
  QUANT_EXCLUDED_BASE_MODELS,
  QUANTS_SUBMIT_BUCKET,
} from '~/shared/constants/quant-studio.constants';

// claimRateLimitAttempt admits everything under isTest; the cap below needs it to count.
vi.mock('~/env/other', () => ({ isDev: false, isProd: true, isTest: false, isPreview: false }));
vi.mock('~/server/redis/fail-open-log', () => ({ logSysRedisFailOpen: vi.fn() }));

const { getSessionUserById, flagOn, exclusions, downloadVersions } = vi.hoisted(() => ({
  getSessionUserById: vi.fn(),
  flagOn: vi.fn<(userId: string) => boolean | undefined>(),
  exclusions: { on: undefined as boolean | undefined },
  downloadVersions: new Map<number, Record<string, unknown>>(),
}));

// Flipt is a network service: only the per-user evaluation is answered here.
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  ensureFliptInitialized: async () => undefined,
  isFliptSync: (flag: string, entityId: string) =>
    flag === 'quantStudio'
      ? flagOn(entityId)
      : flag === 'quantStudioExclusions'
      ? exclusions.on
      : undefined,
}));
// The auth hub answers who a user id is.
vi.mock('@civitai/auth', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createSessionClient: () => ({ getSessionUserById }),
}));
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
// Its own user: flag answers are remembered per user, so FLAGGED would keep an earlier test's.
const EXCLUSIONS_USER = 9;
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

type Recorded = { status: number; body: unknown; headers: Record<string, string> };
let last: Recorded;
async function ask({
  authorization = `Bearer ${ORCHESTRATOR}`,
  ids = String(PUBLIC),
  userId = FLAGGED,
  submit = false,
  permission = 'Quantize',
}: {
  authorization?: string | null;
  ids?: string;
  userId?: number;
  submit?: boolean;
  permission?: string;
} = {}) {
  const out: Recorded = { status: 200, body: undefined, headers: {} };
  const req = {
    method: 'GET',
    headers: authorization ? { authorization } : {},
    cookies: {},
    query: {
      entityIds: ids,
      userId: String(userId),
      permission,
      ...(submit ? { submit: '1' } : {}),
    },
  };
  const res = {
    status(code: number) {
      out.status = code;
      return res;
    },
    json(value: unknown) {
      out.body = value;
      return res;
    },
    setHeader(name: string, value: string) {
      out.headers[name.toLowerCase()] = value;
      return res;
    },
    getHeader: (name: string) => out.headers[name.toLowerCase()],
    end: () => res,
  };
  await permissionsHandler(req as never, res as never);
  last = out;
  return out.body;
}
const cacheHeader = () => last.headers['cache-control'];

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
  flagOn.mockImplementation((id) => [FLAGGED, EXCLUSIONS_USER].map(String).includes(id));
  exclusions.on = undefined;
  dbMock.dbRead.keyValue.findUnique.mockResolvedValue(null as never);
  dbMock.dbWrite.entityAccess.findUnique.mockResolvedValue(null as never);
  dbMock.dbWrite.apiKey.findFirst.mockResolvedValue(null as never);
  // Entity access reads each version's availability from the database: both are public.
  dbMock.dbRead.$queryRaw.mockImplementation((async () =>
    [PUBLIC, GENERATION_ONLY].map((entityId) => ({
      entityId,
      userId: 999,
      availability: 'Public',
      publishedAt: new Date(),
      status: 'Published',
    }))) as never);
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

  // Off by default, new quants only, downloads untouched: civitai/civitai#13085.
  describe('base-model exclusions', () => {
    const baseModel = (name: string) =>
      dbMock.dbRead.modelVersion.findUnique.mockResolvedValue({ baseModel: name } as never);

    it('excludes nothing while the flag has no answer', async () => {
      baseModel(QUANT_EXCLUDED_BASE_MODELS[0]);
      expect(await ask()).toEqual({ [PUBLIC]: true });
    });

    it('answers no for an excluded base model once on, and still grants its download', async () => {
      exclusions.on = true;
      baseModel(QUANT_EXCLUDED_BASE_MODELS[0]);
      expect(await ask({ userId: EXCLUSIONS_USER })).toEqual({ [PUBLIC]: false });
      expect(await ask({ userId: EXCLUSIONS_USER, permission: 'Download' })).toEqual({
        [PUBLIC]: true,
      });
    });

    it('answers no once on when the version cannot be read', async () => {
      exclusions.on = true;
      dbMock.dbRead.modelVersion.findUnique.mockResolvedValue(null as never);
      expect(await ask({ userId: EXCLUSIONS_USER })).toEqual({ [PUBLIC]: false });
    });

    it('leaves other base models alone once on', async () => {
      exclusions.on = true;
      baseModel('SDXL 1.0');
      expect(await ask({ userId: EXCLUSIONS_USER })).toEqual({ [PUBLIC]: true });
    });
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

  it('takes submit only from the orchestrator, and counts nothing otherwise', async () => {
    await ask({ submit: true, authorization: null });
    expect(last.status).toBe(403);
    expect(claims()).toBe(0);
  });

  it('takes submit only with one version', async () => {
    await ask({ submit: true, ids: `${PUBLIC},${GENERATION_ONLY}` });
    expect(last.status).toBe(400);
  });

  it('takes submit only on a Quantize check', async () => {
    await ask({ submit: true, permission: 'Download' });
    expect(last.status).toBe(400);
    expect(claims()).toBe(0);
  });
});
