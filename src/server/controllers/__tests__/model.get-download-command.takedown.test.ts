import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as CommonService from '~/server/services/common.service';
import type * as DeliveryWorker from '~/utils/delivery-worker';
import type * as UserService from '~/server/services/user.service';

/**
 * `model.getDownloadCommand` hands out signed file URLs under its own access check, so it must
 * refuse a deleted or taken-down model to everyone but moderators, as the download route does.
 */

vi.mock('~/server/services/common.service', async (importOriginal) => ({
  ...(await importOriginal<typeof CommonService>()),
  hasEntityAccess: vi.fn(),
}));

vi.mock('~/utils/delivery-worker', async (importOriginal) => ({
  ...(await importOriginal<typeof DeliveryWorker>()),
  resolveDownloadUrl: vi.fn(),
}));

vi.mock('~/server/services/user.service', async (importOriginal) => ({
  ...(await importOriginal<typeof UserService>()),
  bustUserDownloadsCache: vi.fn().mockResolvedValue(undefined),
}));

import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { getDownloadCommandHandler } from '~/server/controllers/model.controller';
import { hasEntityAccess } from '~/server/services/common.service';
import { EntityAccessPermission } from '~/server/common/enums';
import { resolveDownloadUrl } from '~/utils/delivery-worker';

const OWNER = { id: 7, isModerator: false };
const OTHER_USER = { id: 42, isModerator: false };
const MODERATOR = { id: 1, isModerator: true };

// The owner's own key scoped to the procedure.
const SCOPED_KEY = { apiKeyId: 5, apiKeyType: 'User', subject: { type: 'apiKey', id: 5 } };

function call(
  user: { id: number; isModerator: boolean },
  input: { type?: string } = {},
  credential: object = {}
) {
  return getDownloadCommandHandler({
    input: { modelId: 1, modelVersionId: 123, ...input },
    ctx: { user, track: { modelVersionEvent: vi.fn() }, ...credential },
  } as unknown as Parameters<typeof getDownloadCommandHandler>[0]);
}

const MODEL_FILE = {
  id: 10,
  url: 'https://example.invalid/model.safetensors',
  name: 'model.safetensors',
  type: 'Model',
  visibility: 'Public',
  replacedAt: null,
  metadata: {},
  hashes: [{ hash: 'abc' }],
};
const DATASET_FILE = {
  ...MODEL_FILE,
  id: 11,
  url: 'https://example.invalid/data.zip',
  name: 'data.zip',
  type: 'Training Data',
  hashes: [{ hash: 'def' }],
};

function givenModel(
  model: { status?: string; mode?: string | null; poi?: boolean },
  usageControl = 'Download',
  files: object[] = [MODEL_FILE],
  versionStatus = 'Published'
) {
  dbMock.dbRead.modelVersion.findFirst.mockResolvedValue({
    id: 123,
    status: versionStatus,
    name: 'v1',
    trainedWords: [],
    createdAt: new Date('2026-01-01T00:00:00Z'),
    usageControl,
    model: {
      id: 1,
      name: 'Model',
      type: 'Checkpoint',
      status: 'Published',
      userId: OWNER.id,
      mode: null,
      nsfw: false,
      ...model,
    },
    files,
  } as never);
}

// The storage urls of every weights-locked version's files, as the locked-key read returns them.
let lockedUrls: string[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  installFakeCacheRedis();
  lockedUrls = [];
  dbMock.dbRead.$queryRaw.mockImplementation((async () =>
    lockedUrls.map((url) => ({ url }))) as never);
  vi.mocked(hasEntityAccess).mockResolvedValue([
    {
      entityId: 123,
      entityType: 'ModelVersion',
      hasAccess: true,
      permissions: EntityAccessPermission.EarlyAccessDownload,
    },
  ] as never);
  vi.mocked(resolveDownloadUrl).mockResolvedValue({
    url: 'https://example.invalid/signed',
  } as never);
});

describe('model.getDownloadCommand on a taken-down or deleted model', () => {
  it.each([
    ['taken down', 'its owner', { mode: 'TakenDown' }, OWNER],
    ['taken down', 'a signed-in non-owner', { mode: 'TakenDown' }, OTHER_USER],
    ['deleted', 'its owner', { status: 'Deleted' }, OWNER],
  ])('is not found when %s, for %s', async (_state, _who, model, user) => {
    givenModel(model);

    await expect(call(user)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(resolveDownloadUrl).not.toHaveBeenCalled();
  });

  it('is not found, not forbidden, when downloads are also disabled', async () => {
    givenModel({ mode: 'TakenDown' }, 'Generation');

    await expect(call(OTHER_USER)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it.each([
    ['taken down', { mode: 'TakenDown' }],
    ['deleted', { status: 'Deleted' }],
  ])('still gives a moderator the command when %s', async (_state, model) => {
    givenModel(model);

    expect((await call(MODERATOR))?.commands).toHaveLength(1);
  });

  it.each([
    ['its owner', OWNER],
    ['a signed-in non-owner', OTHER_USER],
  ])('gives %s the command for a model that is neither', async (_who, user) => {
    givenModel({});

    expect((await call(user))?.commands).toHaveLength(1);
  });
});

describe('model.getDownloadCommand returns model files only', () => {
  it.each([
    ['a signed-in non-owner', OTHER_USER],
    ['its owner', OWNER],
    ['a moderator', MODERATOR],
  ])('is not found for a training data file asked for by type, for %s', async (_who, user) => {
    // The read is filtered by the requested type, so only the dataset comes back.
    givenModel({}, 'Download', [DATASET_FILE]);

    await expect(call(user, { type: 'Training Data' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(resolveDownloadUrl).not.toHaveBeenCalled();
  });

  it.each([
    ['a signed-in non-owner', OTHER_USER],
    ['its owner', OWNER],
    ['a moderator', MODERATOR],
  ])('never picks a training data file as the primary file, for %s', async (_who, user) => {
    givenModel({}, 'Download', [DATASET_FILE]);

    await expect(call(user)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(resolveDownloadUrl).not.toHaveBeenCalled();
  });

  it('gives the model file when the version also has a training data file (control)', async () => {
    givenModel({}, 'Download', [DATASET_FILE, MODEL_FILE]);

    const result = await call(OTHER_USER);
    expect(result?.commands).toHaveLength(1);
    expect(resolveDownloadUrl).toHaveBeenCalledTimes(1);
    expect(vi.mocked(resolveDownloadUrl).mock.calls[0][0]).toBe(MODEL_FILE.id);
  });

  it('still gives a model file asked for by type (control)', async () => {
    givenModel({}, 'Download', [MODEL_FILE]);

    expect((await call(OTHER_USER, { type: 'Model' }))?.commands).toHaveLength(1);
  });
});

// The command must offer what the download route offers (getFileForModelVersion in
// src/server/services/file.service.ts): its file, POI and version-status rules are the source.
describe('model.getDownloadCommand offers the files the download route offers', () => {
  const PRIVATE_MODEL = { ...MODEL_FILE, visibility: 'Private' };
  const PRIVATE_VAE = { ...MODEL_FILE, id: 13, type: 'VAE', visibility: 'Private' };
  const REPLACED_VAE = {
    ...MODEL_FILE,
    id: 12,
    type: 'VAE',
    replacedAt: new Date('2026-10-01T00:00:00Z'),
  };

  it('is not found for a non-owner when the model file is not Public', async () => {
    givenModel({}, 'Download', [PRIVATE_MODEL]);

    await expect(call(OTHER_USER)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(resolveDownloadUrl).not.toHaveBeenCalled();
  });

  it.each([
    ['its owner', OWNER],
    ['a moderator', MODERATOR],
  ])('still gives %s a file that is not Public (control)', async (_who, user) => {
    givenModel({}, 'Download', [PRIVATE_MODEL]);

    expect((await call(user))?.commands).toHaveLength(1);
  });

  it('leaves a component that is not Public out for a non-owner, and serves the model file', async () => {
    givenModel({}, 'Download', [MODEL_FILE, PRIVATE_VAE]);

    expect((await call(OTHER_USER))?.commands).toHaveLength(1);
    expect(vi.mocked(resolveDownloadUrl).mock.calls.map(([id]) => id)).toEqual([MODEL_FILE.id]);
  });

  it('never adds a replaced component, for anyone', async () => {
    for (const user of [OTHER_USER, OWNER, MODERATOR]) {
      givenModel({}, 'Download', [MODEL_FILE, REPLACED_VAE]);
      vi.mocked(resolveDownloadUrl).mockClear();
      expect((await call(user))?.commands).toHaveLength(1);
      expect(vi.mocked(resolveDownloadUrl).mock.calls.map(([id]) => id)).toEqual([MODEL_FILE.id]);
    }
  });

  it('adds a Public component next to the model file (control)', async () => {
    givenModel({}, 'Download', [MODEL_FILE, { ...PRIVATE_VAE, visibility: 'Public' }]);

    expect((await call(OTHER_USER))?.commands).toHaveLength(2);
  });
});

// Matches the download route's gate (getFileForModelVersion, file.service.ts); see #10842.
describe('model.getDownloadCommand on a POI model', () => {
  it('is not found for a signed-in non-owner', async () => {
    givenModel({ poi: true });

    await expect(call(OTHER_USER)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(resolveDownloadUrl).not.toHaveBeenCalled();
  });

  it.each([
    ['its owner', OWNER],
    ['a moderator', MODERATOR],
  ])('still gives %s the command (control)', async (_who, user) => {
    givenModel({ poi: true });

    expect((await call(user))?.commands).toHaveLength(1);
  });
});

// Matches the download route's gate (getFileForModelVersion, file.service.ts); see #10842.
describe('model.getDownloadCommand on an unpublished version of a published model', () => {
  it('is not found for a signed-in non-owner', async () => {
    givenModel({}, 'Download', [MODEL_FILE], 'Draft');

    await expect(call(OTHER_USER)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(resolveDownloadUrl).not.toHaveBeenCalled();
  });

  it.each([
    ['its owner', OWNER],
    ['a moderator', MODERATOR],
  ])('still gives %s the command (control)', async (_who, user) => {
    givenModel({}, 'Download', [MODEL_FILE], 'Draft');

    expect((await call(user))?.commands).toHaveLength(1);
  });
});

// civitai/civitai#11015
describe('model.getDownloadCommand on a POI-flagged model', () => {
  it('gives the owner the command on a session', async () => {
    givenModel({ poi: true });

    expect((await call(OWNER))?.commands).toHaveLength(1);
  });

  it("is not found on the owner's scoped key", async () => {
    givenModel({ poi: true });

    await expect(call(OWNER, {}, SCOPED_KEY)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(resolveDownloadUrl).not.toHaveBeenCalled();
  });

  it("control: the owner's scoped key still gets its own download-disabled model", async () => {
    givenModel({}, 'Generation');

    expect((await call(OWNER, {}, SCOPED_KEY))?.commands).toHaveLength(1);
  });
});

describe('model.getDownloadCommand on a weights-locked version', () => {
  it.each([
    ['a moderator', MODERATOR],
    ['its owner', OWNER],
    ['another user', OTHER_USER],
  ])('is refused to %s', async (_who, user) => {
    givenModel({}, 'Download');
    const version = await dbMock.dbRead.modelVersion.findFirst();
    dbMock.dbRead.modelVersion.findFirst.mockResolvedValue({ ...version, flags: 128 } as never);

    await expect(call(user)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(resolveDownloadUrl).not.toHaveBeenCalled();
  });

  // docs/features/weights-lock.md: the lock protects the bytes, not the row.
  it.each([
    ['a moderator', MODERATOR],
    ['its owner', OWNER],
  ])(
    "refuses %s an unlocked version's file that shares a locked version's url",
    async (_who, user) => {
      givenModel({}, 'Download');
      lockedUrls = [MODEL_FILE.url];

      await expect(call(user)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      expect(resolveDownloadUrl).not.toHaveBeenCalled();
    }
  );

  // A caller who can't see the version must not learn that it exists and is locked.
  it("answers a caller who can't see a locked version exactly as for a missing one", async () => {
    const errorFor = (user: typeof OWNER) =>
      call(user).then(
        () => null,
        (e: { code: string; message: string }) => ({ code: e.code, message: e.message })
      );
    dbMock.dbRead.modelVersion.findFirst.mockResolvedValue(null as never);
    const missing = await errorFor(OTHER_USER);
    expect(missing).toMatchObject({ code: 'NOT_FOUND' });

    const lock = async (model: { status?: string; poi?: boolean }, versionStatus?: string) => {
      givenModel(model, 'Download', undefined, versionStatus);
      const version = await dbMock.dbRead.modelVersion.findFirst();
      dbMock.dbRead.modelVersion.findFirst.mockResolvedValue({ ...version, flags: 128 } as never);
    };
    await lock({ status: 'Deleted' });
    expect(await errorFor(OTHER_USER)).toEqual(missing);
    expect(await errorFor(OWNER)).toEqual(missing);
    expect(await errorFor(MODERATOR)).toMatchObject({ code: 'UNAUTHORIZED' });

    await lock({ poi: true });
    expect(await errorFor(OTHER_USER)).toEqual(missing);
    expect(await errorFor(OWNER)).toMatchObject({ code: 'UNAUTHORIZED' });

    await lock({}, 'Unpublished');
    expect(await errorFor(OTHER_USER)).toEqual(missing);
    expect(await errorFor(OWNER)).toMatchObject({ code: 'UNAUTHORIZED' });
    expect(await errorFor(MODERATOR)).toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('control: a moderator still gets an unlocked Generation-Only version', async () => {
    givenModel({}, 'Generation');

    expect((await call(MODERATOR))?.commands).toHaveLength(1);
  });
});

// With no paid gate, hasEntityAccess grants everyone, so the viewer's own grant row decides.
// Policy: civitai/civitai#11653.
describe('model.getDownloadCommand on a Generation-only version', () => {
  const grantRow = dbMock.dbWrite.entityAccess.findUnique;
  afterEach(() => grantRow.mockReset());

  it('gives a past buyer whose grant carries the download bit the command', async () => {
    givenModel({}, 'Generation');
    grantRow.mockResolvedValue({ permissions: 3 } as never);

    expect((await call(OTHER_USER))?.commands).toHaveLength(1);
  });

  it.each([
    ['no grant', null],
    ['a generation-only grant', { permissions: 1 }],
  ])('refuses a signed-in non-owner with %s', async (_label, row) => {
    givenModel({}, 'Generation');
    grantRow.mockResolvedValue(row as never);

    await expect(call(OTHER_USER)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(resolveDownloadUrl).not.toHaveBeenCalled();
  });
});
