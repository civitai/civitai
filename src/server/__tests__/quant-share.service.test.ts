import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import type * as EnvOther from '~/env/other';
import type * as FliptClient from '~/server/flipt/client';
import { encodeOwnedToken } from '~/server/orchestrator/orchestrator-token-identity';
import { resetFeatureFlagsStateVersionCacheForTests } from '~/server/services/feature-flags.service';
import { resetUsageLimitConfigCache } from '~/server/services/usage-limit-config.service';
import { createLuaRedis } from '~/server/utils/__tests__/redis-lua-harness';
import type { SessionUser } from '~/types/session';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const { flagOn, shareFlagOn, unreachable, limitsOn, downloadVersions, workflows } = vi.hoisted(
  () => ({
    flagOn: vi.fn<(userId: string) => boolean | undefined>(),
    shareFlagOn: vi.fn<(userId: string, context: Record<string, string>) => boolean | undefined>(),

    unreachable: { value: false },
    /** Usage limits are skipped under NODE_ENV=test; the cap cases turn them back on. */
    limitsOn: { value: false },
    downloadVersions: new Map<number, Record<string, unknown>>(),
    /** The orchestrator's workflows, each readable with its owner's token or the internal client. */
    workflows: new Map<string, { ownerToken: string; data: Record<string, unknown> }>(),
  })
);

vi.mock('~/env/other', async (importOriginal) => ({
  ...(await importOriginal<typeof EnvOther>()),
  get isTest() {
    return !limitsOn.value;
  },
}));
// The orchestrator: a user's token reads only that user's workflows; the internal client reads any.
vi.mock('@civitai/orchestration-client', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getWorkflow: vi.fn(
    async ({
      client,
      path,
    }: {
      client: { getConfig: () => { headers?: unknown } };
      path: { workflowId: string };
    }) => {
      // The internal client's credential is added per request; its config carries an empty bearer.
      const token = new Headers(client.getConfig().headers as HeadersInit)
        .get('authorization')
        ?.replace(/^Bearer\s*/, '');
      const found = workflows.get(path.workflowId);
      const readable = found && (token === '' || token === found.ownerToken);
      if (unreachable.value) throw new Error('orchestrator unreachable');
      return readable
        ? { data: found.data, response: { status: 200 } }
        : { data: undefined, error: { status: 404 }, response: { status: 404 } };
    }
  ),
}));
// Flipt is a network service: only the per-user evaluation is answered here.
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  ensureFliptInitialized: async () => undefined,
  isFliptSync: (flag: string, entityId: string, context: Record<string, string> = {}) =>
    flag === 'quantStudio'
      ? flagOn(entityId)
      : flag === 'quantStudioShare'
      ? shareFlagOn(entityId, context)
      : undefined,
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

import { getWorkflow } from '@civitai/orchestration-client';
import {
  getQuantShares,
  pickQuantDownload,
  removeQuantShare,
  setQuantShareStatus,
  shareQuant,
  sweepQuantShares,
} from '~/server/services/quant-share.service';
import { constants } from '~/server/common/constants';
import { answerQuantize } from '~/server/services/quant-studio.service';
import { getFileForModelVersion, mayDownloadModelVersion } from '~/server/services/file.service';
import { ModelVersionFlag } from '~/shared/constants/model-version-flags.constants';
import { resolveActorFor } from '~/utils/resolve-attribution';

const SHARER = 7;
const UNFLAGGED = 8;
const STRANGER = 9;
const NOT_SHARING = 10;
const FIRST_SHARER = 11;
const CAPPED = 12;
const REFUNDED = 13;
const QUANTIZER = 14;
const MODERATOR = 50;
const MODEL_OWNER = 999;
const DOWNLOADABLE = 100;
const GENERATION_ONLY = 101;
const OTHER_VERSION = 102;
const SOURCE_FILE = 500;
const OTHER_SOURCE_FILE = 501;
const QUANT_URL = 'https://orchestration.civitai.com/v2/consumer/blobs/quant-fp8?sig=x';
const DAY_MS = 24 * 60 * 60 * 1000;

const MIGRATION = path.resolve(
  __dirname,
  '../../../packages/civitai-db-schema/prisma/migrations/20280124120000_quant_share/migration.sql'
);
const SCHEMA = `
  CREATE TABLE "User" (id int PRIMARY KEY, username text);
  CREATE TABLE "Model" (id int PRIMARY KEY, "userId" int NOT NULL);
  CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int NOT NULL);
  CREATE TABLE "ModelFile" (id int PRIMARY KEY, "modelVersionId" int NOT NULL);
  INSERT INTO "User" (id, username) VALUES ${[
    SHARER,
    STRANGER,
    FIRST_SHARER,
    CAPPED,
    REFUNDED,
    MODEL_OWNER,
  ]
    .map((id) => `(${id}, 'u${id}')`)
    .join(', ')};
  INSERT INTO "Model" (id, "userId") VALUES (10, ${MODEL_OWNER});
  INSERT INTO "ModelVersion" (id, "modelId") VALUES (${DOWNLOADABLE}, 10), (${OTHER_VERSION}, 10);
  INSERT INTO "ModelFile" (id, "modelVersionId") VALUES (${SOURCE_FILE}, ${DOWNLOADABLE}), (${OTHER_SOURCE_FILE}, ${OTHER_VERSION});
`;

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(SCHEMA);
  await h.pg.exec(readFileSync(MIGRATION, 'utf8'));
});
afterAll(async () => {
  await h?.stop();
});

const userTokenOf = (id: number) => `user-token-${id}`;
const sessionUser = (id: number, extra: Partial<SessionUser> = {}) =>
  ({ id, username: `u${id}`, isModerator: false, ...extra } as SessionUser);

const versionRow = (id: number, usageControl: string) => ({
  id,
  status: 'Published',
  modelId: 10,
  modelName: 'm',
  modelType: 'Checkpoint',
  modelPublishedAt: new Date(),
  modelStatus: 'Published',
  modelUserId: MODEL_OWNER,
  modelMode: null,
  modelNsfw: false,
  modelAvailability: 'Public',
  modelPoi: false,
  name: 'v1',
  trainedWords: [],
  createdAt: new Date(),
  requireAuth: false,
  usageControl,
  baseModel: 'Flux.1 D',
  flags: 0,
});

/** A succeeded quantization of `versionId` owned by `ownerId`, its blob still held unless `gone`. */
function quantWorkflow(
  workflowId: string,
  { ownerId = SHARER, versionId = DOWNLOADABLE, format = 'fp8', gone = false } = {}
) {
  workflows.set(workflowId, {
    ownerToken: userTokenOf(ownerId),
    data: {
      id: workflowId,
      steps: [
        {
          $type: 'modelQuantization',
          name: 'quantize',
          status: 'succeeded',
          completedAt: new Date().toISOString(),
          input: { model: `urn:air:flux1:checkpoint:civitai:10@${versionId}`, format },
          output: {
            model: {
              id: `blob-${workflowId}`,
              available: !gone,
              url: QUANT_URL,
              size: 2 * 1024 * 1024,
            },
          },
        },
      ],
    },
  });
}

type Seed = {
  status?: 'available' | 'expired' | 'removed';
  modelVersionId?: number;
  sourceFileId?: number;
  format?: string;
  userId?: number;
  workflowId?: string;
  expiresAt?: Date | null;
  checkedAt?: Date | null;
};
/** A QuantShare row as the service would have left it. */
const seedShare = ({
  status = 'available',
  modelVersionId = DOWNLOADABLE,
  sourceFileId = SOURCE_FILE,
  format = 'fp8',
  userId = SHARER,
  workflowId = 'wf-seeded',
  expiresAt = new Date(Date.now() + 10 * DAY_MS),
  checkedAt = null,
}: Seed = {}) =>
  h.prisma.quantShare.create({
    data: {
      status,
      modelVersionId,
      sourceFileId,
      format,
      userId,
      workflowId,
      blobKey: `blob-${workflowId}`,
      sizeKB: 2048,
      expiresAt,
      checkedAt,
    },
  });
const row = (id: number) => h.prisma.quantShare.findUniqueOrThrow({ where: { id } });
const rows = () => h.prisma.quantShare.findMany({ orderBy: { id: 'asc' } });

const share = (workflowId: string, user = sessionUser(SHARER)) =>
  shareQuant({ workflowId, user, req: { headers: {} } as never });

beforeEach(async () => {
  vi.clearAllMocks();
  installFakeCacheRedis();
  // Not 'dev', which swaps every user's token for one shared token.
  setEnv({ ORCHESTRATOR_MODE: 'prod' });
  workflows.clear();
  // The flags are cached per user for seconds; each case sets its own.
  resetFeatureFlagsStateVersionCacheForTests();
  flagOn.mockImplementation((id) => id !== String(UNFLAGGED));
  shareFlagOn.mockImplementation((id) => id !== String(NOT_SHARING));
  unreachable.value = false;
  limitsOn.value = false;
  downloadVersions.clear();
  downloadVersions.set(DOWNLOADABLE, versionRow(DOWNLOADABLE, 'Download'));
  downloadVersions.set(GENERATION_ONLY, versionRow(GENERATION_ONLY, 'Generation'));

  await h.pg.exec('TRUNCATE "QuantShare" RESTART IDENTITY');
  // The share table is Postgres; both clients are the PGlite one, so the replica is never behind
  // unless a test says so.
  for (const db of [dbMock.dbRead, dbMock.dbWrite]) {
    const qs = db.quantShare;
    qs.findFirst.mockImplementation(((a: never) => h.prisma.quantShare.findFirst(a)) as never);
    qs.findMany.mockImplementation(((a: never) => h.prisma.quantShare.findMany(a)) as never);
    qs.create.mockImplementation(((a: never) => h.prisma.quantShare.create(a)) as never);
    qs.update.mockImplementation(((a: never) => h.prisma.quantShare.update(a)) as never);
    qs.updateMany.mockImplementation(((a: never) => h.prisma.quantShare.updateMany(a)) as never);
  }

  // Each user's cached orchestrator token, and an account in good standing.
  redisMock.sysRedis.hGet.mockImplementation((async (_key: string, field: string) =>
    encodeOwnedToken(Number(field), userTokenOf(Number(field)))) as never);
  dbMock.dbWrite.user.findUnique.mockResolvedValue({ muted: false, bannedAt: null } as never);

  dbMock.dbRead.keyValue.findUnique.mockResolvedValue(null as never);
  // Quantizable, so the refusals below come from the rule under test.
  dbMock.dbRead.modelVersion.findUnique.mockResolvedValue({
    baseModel: 'ZImageTurbo',
    model: { userId: constants.system.officialUserId },
  } as never);
  dbMock.dbRead.$queryRaw.mockImplementation((async () =>
    [DOWNLOADABLE, GENERATION_ONLY].map((entityId) => ({
      entityId,
      userId: MODEL_OWNER,
      availability: 'Public',
      publishedAt: new Date(),
      status: 'Published',
    }))) as never);
  dbMock.dbRead.modelFile.findMany.mockResolvedValue([
    { id: SOURCE_FILE, type: 'Model', metadata: { format: 'SafeTensor', fp: 'fp16' } },
  ] as never);
});

describe('shareQuant', () => {
  it('lists the quant from what the workflow says, not the request', async () => {
    quantWorkflow('wf-1');

    const { id } = await share('wf-1');
    expect(await row(id)).toMatchObject({
      modelVersionId: DOWNLOADABLE,
      sourceFileId: SOURCE_FILE,
      format: 'fp8',
      userId: SHARER,
      workflowId: 'wf-1',
      blobKey: 'blob-wf-1',
      sizeKB: 2048,
      status: 'available',
    });
  });

  it('takes the source from the live public files, never a deleted, replaced or private one', async () => {
    const file = (id: number, over: Record<string, unknown> = {}) => ({
      id,
      type: 'Model',
      metadata: { format: 'SafeTensor', fp: 'fp16' },
      deletedAt: null,
      replacedAt: null,
      visibility: 'Public',
      ...over,
    });
    const files = [
      file(901, { deletedAt: new Date() }),
      file(902, { replacedAt: new Date() }),
      file(903, { visibility: 'Private' }),
      file(SOURCE_FILE),
    ];
    dbMock.dbRead.modelFile.findMany.mockImplementation((async ({
      where,
    }: {
      where: Record<string, unknown>;
    }) =>
      files.filter((f) =>
        Object.entries(where).every(
          ([k, v]) => k === 'modelVersionId' || (f as Record<string, unknown>)[k] === v
        )
      )) as never);
    await h.prisma.$executeRawUnsafe(
      `INSERT INTO "ModelFile" (id, "modelVersionId") VALUES (901, ${DOWNLOADABLE}), (902, ${DOWNLOADABLE}), (903, ${DOWNLOADABLE}) ON CONFLICT DO NOTHING`
    );
    quantWorkflow('wf-src');

    const { id } = await share('wf-src');
    expect(await row(id)).toMatchObject({ sourceFileId: SOURCE_FILE });
  });

  it("refuses another user's workflow", async () => {
    quantWorkflow('wf-theirs', { ownerId: STRANGER });

    await expect(share('wf-theirs')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await rows()).toEqual([]);
  });

  it('refuses a user Quant Studio is off for, before asking the orchestrator', async () => {
    quantWorkflow('wf-2', { ownerId: UNFLAGGED });

    await expect(share('wf-2', sessionUser(UNFLAGGED))).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(getWorkflow).not.toHaveBeenCalled();
  });

  it('refuses a user sharing is off for, before asking the orchestrator', async () => {
    quantWorkflow('wf-2', { ownerId: NOT_SHARING });

    await expect(share('wf-2', sessionUser(NOT_SHARING))).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(getWorkflow).not.toHaveBeenCalled();
  });

  it("reads the moderator cohort from the stored account, not the key's withheld viewer", async () => {
    // A moderator calling with the Studio's System key arrives with isModerator withheld.
    shareFlagOn.mockImplementation((_id, context) => context.isModerator === 'true');
    dbMock.dbRead.user.findUnique.mockResolvedValue({ isModerator: true } as never);
    quantWorkflow('wf-mod');

    await expect(share('wf-mod', sessionUser(SHARER))).resolves.toMatchObject({
      id: expect.any(Number),
    });
  });

  it('refuses a quant of a version the user may not download', async () => {
    quantWorkflow('wf-3', { versionId: GENERATION_ONLY });

    await expect(share('wf-3')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await rows()).toEqual([]);
  });

  it('answers 409 when that format of the source is already shared', async () => {
    await seedShare({ userId: FIRST_SHARER });
    quantWorkflow('wf-4');

    await expect(share('wf-4')).rejects.toMatchObject({
      code: 'CONFLICT',
      message: `Already shared by @u${FIRST_SHARER}`,
    });
    expect(await rows()).toHaveLength(1);
  });

  it('refuses a quant the creator or a moderator removed, writing nothing', async () => {
    const { id } = await seedShare({ userId: FIRST_SHARER });
    await removeQuantShare({ id, user: sessionUser(MODERATOR, { isModerator: true }) });
    quantWorkflow('wf-6');

    await expect(share('wf-6')).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'This quant was removed from this model',
    });
    expect(await rows()).toHaveLength(1);
  });

  it('revives an expired share in place with the re-created quant, keeping its first sharer', async () => {
    const { id } = await seedShare({
      userId: FIRST_SHARER,
      status: 'expired',
      workflowId: 'wf-old',
      expiresAt: new Date(Date.now() - DAY_MS),
    });
    quantWorkflow('wf-7');

    expect(await share('wf-7')).toEqual({ id });
    expect(await rows()).toHaveLength(1);
    const revived = await row(id);
    expect(revived).toMatchObject({
      status: 'available',
      userId: FIRST_SHARER,
      workflowId: 'wf-7',
      blobKey: 'blob-wf-7',
    });
    expect(revived.expiresAt!.getTime()).toBeGreaterThan(Date.now());
  });

  it('shares again once the sweep delisted the earlier share, beside other formats and sources', async () => {
    await seedShare({ userId: FIRST_SHARER, status: 'removed' });
    await seedShare({ userId: FIRST_SHARER, format: 'nf4', workflowId: 'wf-nf4' });
    await seedShare({
      userId: FIRST_SHARER,
      modelVersionId: OTHER_VERSION,
      sourceFileId: OTHER_SOURCE_FILE,
      workflowId: 'wf-other-source',
    });
    quantWorkflow('wf-5');

    const { id } = await share('wf-5');
    expect(await row(id)).toMatchObject({ format: 'fp8', userId: SHARER, status: 'available' });
  });

  describe('with usage limits on', () => {
    beforeEach(() => {
      limitsOn.value = true;
      resetUsageLimitConfigCache();
      // The claim and refund scripts run for real, in Lua, on one in-memory bucket store.
      redisMock.redis.packed.hGet.mockResolvedValue([] as never);
      redisMock.redis.eval.mockImplementation(createLuaRedis(Date.now()).eval as never);
    });

    it('refuses past the daily cap, writing nothing', async () => {
      const formats = ['f1', 'f2', 'f3', 'f4', 'f5'];
      for (const format of formats) {
        quantWorkflow(`wf-${format}`, { ownerId: CAPPED, format });
        await share(`wf-${format}`, sessionUser(CAPPED));
      }
      quantWorkflow('wf-f6', { ownerId: CAPPED, format: 'f6' });

      await expect(share('wf-f6', sessionUser(CAPPED))).rejects.toMatchObject({
        code: 'TOO_MANY_REQUESTS',
      });
      expect((await rows()).map((r) => r.format)).toEqual(formats);
    });

    it('answers 409 to a share that lost the race, without counting it', async () => {
      for (const format of ['f1', 'f2', 'f3', 'f4']) {
        quantWorkflow(`wf-${format}`, { ownerId: REFUNDED, format });
        await share(`wf-${format}`, sessionUser(REFUNDED));
      }
      // The replica has not seen the first share yet, so only the insert can catch the second.
      dbMock.dbRead.quantShare.findFirst.mockResolvedValueOnce(null as never);
      quantWorkflow('wf-f1-again', { ownerId: REFUNDED, format: 'f1' });
      await expect(share('wf-f1-again', sessionUser(REFUNDED))).rejects.toMatchObject({
        code: 'CONFLICT',
        message: 'That quant was just shared',
      });
      // A failed statement drops PGlite's one connection.
      await h.recover();

      // The race was refunded, so the fifth of five still goes through.
      quantWorkflow('wf-f5', { ownerId: REFUNDED, format: 'f5' });
      await expect(share('wf-f5', sessionUser(REFUNDED))).resolves.toMatchObject({
        id: expect.any(Number),
      });
      expect(await rows()).toHaveLength(5);
    });
  });
});

describe('answerQuantize', () => {
  const ask = (user: SessionUser | undefined, submit = false, versionIds = [DOWNLOADABLE]) =>
    answerQuantize({ versionIds, user, submit, req: { headers: {} } as never });

  it('answers yes per version the user may download', async () => {
    expect(await ask(sessionUser(SHARER), false, [DOWNLOADABLE, GENERATION_ONLY])).toEqual({
      [DOWNLOADABLE]: true,
      [GENERATION_ONLY]: false,
    });
  });

  it('answers no to a user Quant Studio is off for, or to nobody', async () => {
    expect(await ask(sessionUser(UNFLAGGED))).toEqual({ [DOWNLOADABLE]: false });
    expect(await ask(undefined)).toEqual({ [DOWNLOADABLE]: false });
  });

  describe('with usage limits on', () => {
    beforeEach(() => {
      limitsOn.value = true;
      resetUsageLimitConfigCache();
      redisMock.redis.packed.hGet.mockResolvedValue([] as never);
      redisMock.redis.eval.mockImplementation(createLuaRedis(Date.now()).eval as never);
    });

    it('answers no to a submit once the user is at the daily cap, and reads never count', async () => {
      const user = sessionUser(QUANTIZER);
      for (let i = 0; i < 20; i++) expect(await ask(user)).toEqual({ [DOWNLOADABLE]: true });
      for (let i = 0; i < 10; i++) expect(await ask(user, true)).toEqual({ [DOWNLOADABLE]: true });

      expect(await ask(user, true)).toEqual({ [DOWNLOADABLE]: false });
      expect(await ask(user)).toEqual({ [DOWNLOADABLE]: true });
    });

    it('spends nothing on a refused submit', async () => {
      const user = sessionUser(QUANTIZER);
      for (let i = 0; i < 10; i++) {
        expect(await ask(user, true, [GENERATION_ONLY])).toEqual({ [GENERATION_ONLY]: false });
      }
      expect(await ask(user, true)).toEqual({ [DOWNLOADABLE]: true });
    });
  });
});

describe('a weights-locked version', () => {
  const OWNER = sessionUser(MODEL_OWNER);
  const MOD = sessionUser(MODERATOR, { isModerator: true });
  const everyone = [sessionUser(SHARER), OWNER, MOD];
  const lock = (versionId: number) =>
    downloadVersions.set(versionId, {
      ...versionRow(versionId, 'Download'),
      flags: ModelVersionFlag.WeightsLocked,
    });

  beforeEach(() => lock(DOWNLOADABLE));

  it('cannot be quantized by anyone, the owner and moderators included', async () => {
    for (const user of everyone) {
      for (const submit of [false, true])
        expect(
          await answerQuantize({
            versionIds: [DOWNLOADABLE],
            user,
            submit,
            req: { headers: {} } as never,
          })
        ).toEqual({ [DOWNLOADABLE]: false });
      // Studio gates My quants downloads on this.
      expect(await mayDownloadModelVersion(DOWNLOADABLE, user)).toBe(false);
    }
  });

  it('cannot be shared by anyone, the owner and moderators included, writing nothing', async () => {
    for (const user of everyone) {
      quantWorkflow(`wf-${user.id}`, { ownerId: user.id });
      await expect(share(`wf-${user.id}`, user)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(await rows()).toEqual([]);
  });

  it("stops serving a quant shared before the lock, through the download route's own gate", async () => {
    const { id } = await seedShare({ workflowId: 'wf-dl' });
    quantWorkflow('wf-dl');
    for (const user of everyone) {
      const picked = await pickQuantDownload({
        quantId: id,
        modelVersionId: DOWNLOADABLE,
        gate: (args) =>
          getFileForModelVersion({
            ...args,
            user,
            attribution: { caller: 'download-route', actor: resolveActorFor(user) },
            redCapable: false,
          }),
      });
      expect(picked).toEqual({
        fileResult: { status: 'downloads-disabled' },
        modelVersionId: DOWNLOADABLE,
      });
    }
  });
});

describe('getQuantShares', () => {
  it('lists ready shares first, then expired, newest first, never a removed one', async () => {
    const day = (n: number) => new Date(Date.now() - n * DAY_MS);
    const older = await seedShare({ format: 'int8', workflowId: 'wf-a' });
    const expired = await seedShare({ format: 'nf4', workflowId: 'wf-b', status: 'expired' });
    const newer = await seedShare({ format: 'fp8', workflowId: 'wf-c' });
    await seedShare({ format: 'int4', workflowId: 'wf-d', status: 'removed' });
    await h.prisma.quantShare.update({ where: { id: older.id }, data: { createdAt: day(2) } });
    await h.prisma.quantShare.update({ where: { id: newer.id }, data: { createdAt: day(1) } });

    const listed = await getQuantShares(DOWNLOADABLE, sessionUser(SHARER));
    expect(listed.map((q) => q.id)).toEqual([newer.id, older.id, expired.id]);
  });

  it('lists nothing to a caller Quant Studio is off for, or to nobody', async () => {
    await seedShare();

    expect(await getQuantShares(DOWNLOADABLE, sessionUser(UNFLAGGED))).toEqual([]);
    expect(await getQuantShares(DOWNLOADABLE, undefined)).toEqual([]);
    expect(await getQuantShares(DOWNLOADABLE, sessionUser(SHARER))).toHaveLength(1);
  });

  it('lists nothing on a version the caller may not download', async () => {
    await h.prisma.$executeRawUnsafe(
      `INSERT INTO "ModelVersion" (id, "modelId") VALUES (${GENERATION_ONLY}, 10) ON CONFLICT DO NOTHING`
    );
    await h.prisma.$executeRawUnsafe(
      `INSERT INTO "ModelFile" (id, "modelVersionId") VALUES (502, ${GENERATION_ONLY}) ON CONFLICT DO NOTHING`
    );
    await seedShare({ modelVersionId: GENERATION_ONLY, sourceFileId: 502, workflowId: 'wf-gen' });

    expect(await getQuantShares(GENERATION_ONLY, sessionUser(SHARER))).toEqual([]);
  });
});

describe('removeQuantShare', () => {
  it("lets the source model's creator remove it", async () => {
    const { id } = await seedShare();

    await removeQuantShare({ id, user: sessionUser(MODEL_OWNER) });
    expect(await row(id)).toMatchObject({ status: 'removed', removedBy: MODEL_OWNER });
  });

  it('lets a moderator remove it', async () => {
    const { id } = await seedShare();

    await removeQuantShare({ id, user: sessionUser(MODERATOR, { isModerator: true }) });
    expect(await row(id)).toMatchObject({ status: 'removed', removedBy: MODERATOR });
  });

  it('refuses anyone else, the sharer included', async () => {
    const { id } = await seedShare();

    for (const userId of [STRANGER, SHARER])
      await expect(removeQuantShare({ id, user: sessionUser(userId) })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    expect(await row(id)).toMatchObject({ status: 'available', removedBy: null });
  });

  it('answers not found for a removed share or an unknown id, keeping who removed it', async () => {
    const { id } = await seedShare({ status: 'removed' });
    await h.prisma.quantShare.update({ where: { id }, data: { removedBy: MODERATOR } });

    for (const target of [id, id + 1])
      await expect(
        removeQuantShare({ id: target, user: sessionUser(MODEL_OWNER) })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await row(id)).toMatchObject({ removedBy: MODERATOR });
  });
});

describe('pickQuantDownload', () => {
  const gate = vi.fn();
  beforeEach(() => {
    gate.mockReset().mockResolvedValue({ status: 'success', url: 'https://source-file' });
  });
  const pick = (quantId: number, modelVersionId = DOWNLOADABLE) =>
    pickQuantDownload({ quantId, modelVersionId, gate });

  it("puts the source file through the gate, then serves the quant's URL", async () => {
    const seeded = await seedShare({ workflowId: 'wf-dl' });
    quantWorkflow('wf-dl');

    const picked = await pick(seeded.id);
    expect(gate).toHaveBeenCalledWith({ modelVersionId: DOWNLOADABLE, fileId: SOURCE_FILE });
    expect(picked).toMatchObject({ quant: 'served', fileResult: { url: QUANT_URL } });
    // Already available: nothing is written.
    expect(await row(seeded.id)).toEqual(seeded);
  });

  it('answers not found for an unknown id, a removed share or another version, before the gate', async () => {
    const removed = await seedShare({ workflowId: 'wf-dl', status: 'removed' });
    const elsewhere = await seedShare({
      workflowId: 'wf-dl',
      modelVersionId: OTHER_VERSION,
      sourceFileId: OTHER_SOURCE_FILE,
    });
    quantWorkflow('wf-dl');

    for (const id of [removed.id, elsewhere.id, elsewhere.id + 1])
      expect(await pick(id)).toEqual({
        fileResult: { status: 'not-found' },
        modelVersionId: DOWNLOADABLE,
      });
    expect(gate).not.toHaveBeenCalled();
  });

  it("passes the source file's refusal through without serving the quant", async () => {
    const { id } = await seedShare({ workflowId: 'wf-dl' });
    quantWorkflow('wf-dl');
    gate.mockResolvedValue({ status: 'unauthorized' });

    expect(await pick(id)).toEqual({
      fileResult: { status: 'unauthorized' },
      modelVersionId: DOWNLOADABLE,
    });
  });

  it('answers expired, and records it, once the orchestrator no longer holds the file', async () => {
    const { id } = await seedShare({ workflowId: 'wf-dl' });
    quantWorkflow('wf-dl', { gone: true });

    expect((await pick(id)).quant).toBe('expired');
    expect((await row(id)).status).toBe('expired');
  });

  it('serves an expired share again, and lists it again, if the file is back', async () => {
    const { id } = await seedShare({
      workflowId: 'wf-dl',
      status: 'expired',
      expiresAt: new Date(Date.now() - DAY_MS),
    });
    quantWorkflow('wf-dl');

    expect((await pick(id)).quant).toBe('served');
    const after = await row(id);
    expect(after.status).toBe('available');
    expect(after.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 29 * DAY_MS);
  });

  it('leaves the status alone when the orchestrator does not answer', async () => {
    const seeded = await seedShare({ workflowId: 'wf-dl' });
    quantWorkflow('wf-dl');
    unreachable.value = true;

    expect((await pick(seeded.id)).quant).toBe('unknown');
    expect(await row(seeded.id)).toEqual(seeded);
  });
});

describe('setQuantShareStatus', () => {
  it('never brings back a removed share', async () => {
    const { id } = await seedShare({ status: 'removed' });

    await setQuantShareStatus(id, 'available');
    expect((await row(id)).status).toBe('removed');
  });

  it('keeps when an expired share was found gone', async () => {
    const foundGone = new Date(Date.now() - 5 * DAY_MS);
    const { id } = await seedShare({ status: 'expired', checkedAt: foundGone });

    await setQuantShareStatus(id, 'expired');
    expect((await row(id)).checkedAt).toEqual(foundGone);
  });
});

describe('sweepQuantShares', () => {
  const past = () => new Date(Date.now() - DAY_MS);

  it('extends a due share the orchestrator still holds, and expires a gone one', async () => {
    const live = await seedShare({ workflowId: 'wf-live', format: 'a', expiresAt: past() });
    const gone = await seedShare({ workflowId: 'wf-gone', format: 'b', expiresAt: past() });
    quantWorkflow('wf-live');
    quantWorkflow('wf-gone', { gone: true });

    expect(await sweepQuantShares()).toEqual({ delisted: 0, checked: 2, expired: 1 });
    const liveAfter = await row(live.id);
    expect(liveAfter.status).toBe('available');
    expect(liveAfter.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 29 * DAY_MS);
    expect((await row(gone.id)).status).toBe('expired');
  });

  it('reads only available shares past their expiry', async () => {
    await seedShare({ workflowId: 'wf-fresh', format: 'a' });
    await seedShare({
      workflowId: 'wf-expired',
      format: 'b',
      status: 'expired',
      expiresAt: past(),
    });
    quantWorkflow('wf-fresh');
    quantWorkflow('wf-expired');

    expect(await sweepQuantShares()).toEqual({ delisted: 0, checked: 0, expired: 0 });
    expect(getWorkflow).not.toHaveBeenCalled();
  });

  it('leaves a due share alone when the orchestrator does not answer', async () => {
    const seeded = await seedShare({ workflowId: 'wf-live', expiresAt: past() });
    quantWorkflow('wf-live');
    unreachable.value = true;

    expect(await sweepQuantShares()).toEqual({ delisted: 0, checked: 1, expired: 0 });
    expect(await row(seeded.id)).toEqual(seeded);
  });

  it('delists a share 30 days after it was found gone, never a live or removed one', async () => {
    const live = await seedShare({ format: 'd', checkedAt: new Date(Date.now() - 31 * DAY_MS) });
    const old = await seedShare({
      status: 'expired',
      format: 'a',
      checkedAt: new Date(Date.now() - 31 * DAY_MS),
    });
    const recent = await seedShare({
      status: 'expired',
      format: 'b',
      checkedAt: new Date(Date.now() - 5 * DAY_MS),
    });
    const removed = await seedShare({ status: 'removed', format: 'c', expiresAt: past() });
    quantWorkflow('wf-seeded');

    expect(await sweepQuantShares()).toMatchObject({ delisted: 1, checked: 0 });
    expect((await row(old.id)).status).toBe('removed');
    expect((await row(recent.id)).status).toBe('expired');
    expect(await row(removed.id)).toEqual(removed);
    expect(await row(live.id)).toEqual(live);
  });
});
