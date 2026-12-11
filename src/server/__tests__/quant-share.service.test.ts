import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import type * as FliptClient from '~/server/flipt/client';
import { encodeOwnedToken } from '~/server/orchestrator/orchestrator-token-identity';
import type { SessionUser } from '~/types/session';

const { flagOn, shareFlagOn, unreachable, downloadVersions, workflows } = vi.hoisted(() => ({
  flagOn: vi.fn<(userId: string) => boolean | undefined>(),
  shareFlagOn: vi.fn<(userId: string) => boolean | undefined>(),
  unreachable: { value: false },
  downloadVersions: new Map<number, Record<string, unknown>>(),
  /** The orchestrator's workflows, each readable with its owner's token or the internal client. */
  workflows: new Map<string, { ownerToken: string; data: Record<string, unknown> }>(),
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
  isFliptSync: (flag: string, entityId: string) =>
    flag === 'quantStudio'
      ? flagOn(entityId)
      : flag === 'quantStudioShare'
      ? shareFlagOn(entityId)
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
  pickQuantDownload,
  removeQuantShare,
  shareQuant,
} from '~/server/services/quant-share.service';

const SHARER = 7;
const UNFLAGGED = 8;
const STRANGER = 9;
const NOT_SHARING = 10;
const MODERATOR = 50;
const MODEL_OWNER = 999;
const DOWNLOADABLE = 100;
const GENERATION_ONLY = 101;
const SOURCE_FILE = 500;
const QUANT_URL = 'https://orchestration.civitai.com/v2/consumer/blobs/quant-fp8?sig=x';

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
  { ownerId = SHARER, versionId = DOWNLOADABLE, gone = false } = {}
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
          input: { model: `urn:air:flux1:checkpoint:civitai:10@${versionId}`, format: 'fp8' },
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

const share = (workflowId: string, user = sessionUser(SHARER)) =>
  shareQuant({ workflowId, user, req: { headers: {} } as never });
const created = () => dbMock.dbWrite.quantShare.create.mock.calls;

beforeEach(() => {
  vi.clearAllMocks();
  installFakeCacheRedis();
  // Not 'dev', which swaps every user's token for one shared token.
  setEnv({ ORCHESTRATOR_MODE: 'prod' });
  workflows.clear();
  flagOn.mockImplementation((id) => id !== String(UNFLAGGED));
  shareFlagOn.mockImplementation((id) => id !== String(NOT_SHARING));
  unreachable.value = false;
  downloadVersions.clear();
  downloadVersions.set(DOWNLOADABLE, versionRow(DOWNLOADABLE, 'Download'));
  downloadVersions.set(GENERATION_ONLY, versionRow(GENERATION_ONLY, 'Generation'));

  // Each user's cached orchestrator token, and an account in good standing.
  redisMock.sysRedis.hGet.mockImplementation((async (_key: string, field: string) =>
    encodeOwnedToken(Number(field), userTokenOf(Number(field)))) as never);
  dbMock.dbWrite.user.findUnique.mockResolvedValue({ muted: false, bannedAt: null } as never);

  dbMock.dbRead.keyValue.findUnique.mockResolvedValue(null as never);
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
  dbMock.dbRead.quantShare.findFirst.mockResolvedValue(null as never);
  dbMock.dbWrite.quantShare.create.mockResolvedValue({ id: 1 } as never);
});

describe('shareQuant', () => {
  it('lists the quant from what the workflow says, not the request', async () => {
    quantWorkflow('wf-1');

    await expect(share('wf-1')).resolves.toEqual({ id: 1 });
    expect(created()).toHaveLength(1);
    expect(created()[0][0].data).toMatchObject({
      modelVersionId: DOWNLOADABLE,
      sourceFileId: SOURCE_FILE,
      format: 'fp8',
      userId: SHARER,
      workflowId: 'wf-1',
      blobKey: 'blob-wf-1',
      sizeKB: 2048,
    });
  });

  it("refuses another user's workflow", async () => {
    quantWorkflow('wf-theirs', { ownerId: STRANGER });

    await expect(share('wf-theirs')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(created()).toHaveLength(0);
  });

  it('refuses a user Quant Studio is off for, before asking the orchestrator', async () => {
    quantWorkflow('wf-2', { ownerId: UNFLAGGED });

    await expect(share('wf-2', sessionUser(UNFLAGGED))).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(getWorkflow).not.toHaveBeenCalled();
    expect(created()).toHaveLength(0);
  });

  it('refuses a user sharing is off for, before asking the orchestrator', async () => {
    quantWorkflow('wf-2', { ownerId: NOT_SHARING });

    await expect(share('wf-2', sessionUser(NOT_SHARING))).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(getWorkflow).not.toHaveBeenCalled();
  });

  it('refuses a quant of a version the user may not download', async () => {
    quantWorkflow('wf-3', { versionId: GENERATION_ONLY });

    await expect(share('wf-3')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(created()).toHaveLength(0);
  });

  it('answers 409 when that format of the source is already shared', async () => {
    quantWorkflow('wf-4');
    dbMock.dbRead.quantShare.findFirst.mockResolvedValue({ user: { username: 'first' } } as never);

    await expect(share('wf-4')).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'Already shared by @first',
    });
    expect(created()).toHaveLength(0);
  });
});

describe('removeQuantShare', () => {
  beforeEach(() => {
    dbMock.dbRead.quantShare.findFirst.mockResolvedValue({
      modelVersion: { model: { userId: MODEL_OWNER } },
    } as never);
  });
  const removedBy = () =>
    dbMock.dbWrite.quantShare.update.mock.calls.map(([args]) => args.data.removedBy);

  it("lets the source model's creator remove it", async () => {
    await removeQuantShare({ id: 1, user: sessionUser(MODEL_OWNER) });
    expect(removedBy()).toEqual([MODEL_OWNER]);
  });

  it('lets a moderator remove it', async () => {
    await removeQuantShare({ id: 1, user: sessionUser(MODERATOR, { isModerator: true }) });
    expect(removedBy()).toEqual([MODERATOR]);
  });

  it('refuses anyone else, the sharer included', async () => {
    for (const id of [STRANGER, SHARER])
      await expect(removeQuantShare({ id: 1, user: sessionUser(id) })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    expect(removedBy()).toEqual([]);
  });
});

describe('pickQuantDownload', () => {
  const gate = vi.fn();
  const statusWrites = () =>
    dbMock.dbWrite.quantShare.updateMany.mock.calls.map(([args]) => args.data.status);

  beforeEach(() => {
    gate.mockReset().mockResolvedValue({ status: 'success', url: 'https://source-file' });
    dbMock.dbRead.quantShare.findFirst.mockResolvedValue({
      id: 1,
      sourceFileId: SOURCE_FILE,
      workflowId: 'wf-dl',
      format: 'fp8',
      status: 'available',
    } as never);
  });
  const pick = () => pickQuantDownload({ quantId: 1, modelVersionId: DOWNLOADABLE, gate });

  it("puts the source file through the gate, then serves the quant's URL", async () => {
    quantWorkflow('wf-dl');

    const picked = await pick();
    expect(gate).toHaveBeenCalledWith({ modelVersionId: DOWNLOADABLE, fileId: SOURCE_FILE });
    expect(picked).toMatchObject({ quant: 'served', fileResult: { url: QUANT_URL } });
  });

  it("passes the source file's refusal through without serving the quant", async () => {
    quantWorkflow('wf-dl');
    gate.mockResolvedValue({ status: 'unauthorized' });

    const picked = await pick();
    expect(picked).toEqual({
      fileResult: { status: 'unauthorized' },
      modelVersionId: DOWNLOADABLE,
    });
  });

  it('answers expired, and records it, once the orchestrator no longer holds the file', async () => {
    quantWorkflow('wf-dl', { gone: true });

    expect((await pick()).quant).toBe('expired');
    expect(statusWrites()).toEqual(['expired']);
  });

  it('leaves the status alone when the orchestrator does not answer', async () => {
    quantWorkflow('wf-dl');
    unreachable.value = true;

    expect((await pick()).quant).toBe('unknown');
    expect(statusWrites()).toEqual([]);
  });
});
