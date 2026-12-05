import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as CommonService from '~/server/services/common.service';
import type * as DeliveryWorker from '~/utils/delivery-worker';
import type * as UserService from '~/server/services/user.service';

// The download-command path emits the same Download event the download route does, so an internal
// service (the system account) must not count here either while real users still do.

// The restriction list and the hosts are read from the environment at import; ZZ is restricted.
vi.hoisted(() => {
  vi.stubEnv('REGION_RESTRICTION_CONFIG', 'ZZ:2000-01-01');
  vi.stubEnv('SERVER_DOMAIN_BLUE', 'civitai.com');
  vi.stubEnv('SERVER_DOMAIN_RED', 'civitai.red');
});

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
import { constants } from '~/server/common/constants';
import { getDownloadCommandHandler } from '~/server/controllers/model.controller';
import { hasEntityAccess } from '~/server/services/common.service';
import { EntityAccessPermission } from '~/server/common/enums';
import { resolveDownloadUrl } from '~/utils/delivery-worker';

const modelVersionEvent = vi.fn();

function call(userId: number, req?: { headers: Record<string, string> }) {
  return getDownloadCommandHandler({
    input: { modelId: 1, modelVersionId: 123 },
    ctx: {
      user: { id: userId, isModerator: false },
      track: { modelVersionEvent },
      req,
    },
  } as unknown as Parameters<typeof getDownloadCommandHandler>[0]);
}

beforeEach(() => {
  vi.clearAllMocks();
  installFakeCacheRedis();
  dbMock.dbRead.$queryRaw.mockResolvedValue([] as never);
  dbMock.dbRead.modelVersion.findFirst.mockResolvedValue({
    id: 123,
    status: 'Published',
    name: 'v1',
    trainedWords: [],
    createdAt: new Date('2026-01-01T00:00:00Z'),
    usageControl: 'Download',
    model: {
      id: 1,
      name: 'Model',
      type: 'Checkpoint',
      status: 'Published',
      userId: 7,
      mode: null,
      nsfw: false,
    },
    files: [
      {
        id: 10,
        url: 'https://example.invalid/model.safetensors',
        name: 'model.safetensors',
        type: 'Model',
        visibility: 'Public',
        replacedAt: null,
        metadata: {},
        hashes: [{ hash: 'abc' }],
      },
    ],
  } as never);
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

describe('getDownloadCommandHandler Download events', () => {
  it('the system account gets the command and emits no Download event', async () => {
    const result = await call(constants.system.user.id);

    expect(result?.commands).toHaveLength(1);
    expect(modelVersionEvent).not.toHaveBeenCalled();
  });

  it('a real user emits one Download event', async () => {
    const result = await call(42);

    expect(result?.commands).toHaveLength(1);
    expect(modelVersionEvent).toHaveBeenCalledTimes(1);
    expect(modelVersionEvent.mock.calls[0][0]).toMatchObject({
      type: 'Download',
      modelVersionId: 123,
    });
  });
});

describe('getDownloadCommandHandler names', () => {
  const mature = {
    id: 1,
    name: 'Red title',
    type: 'Checkpoint',
    nsfw: true,
    nsfwLevel: 28,
    sfwName: null,
    sfwCoverImageId: null,
    meta: null,
  };
  beforeEach(() => {
    const version = dbMock.dbRead.modelVersion.findFirst.getMockImplementation();
    dbMock.dbRead.modelVersion.findFirst.mockImplementation((async (...args: never[]) => {
      const row = (await version?.(...args)) as { model: object; files: object[] };
      return {
        ...row,
        name: 'Red version',
        model: { ...row.model, name: 'Red title', nsfw: true },
        files: [{ ...row.files[0], name: 'red_title_v1.safetensors' }],
      };
    }) as never);
    dbMock.dbRead.model.findMany.mockResolvedValue([mature] as never);
    dbMock.dbRead.modelVersion.findMany.mockResolvedValue([{ id: 123, modelId: 1 }] as never);
  });
  const resource = async (host: string, country: string) =>
    (await call(42, { headers: { host, 'cf-ipcountry': country } }))!.commands[0].resource;

  it.each([
    ['civitai.com', 'an unrestricted region', 'US'],
    ['civitai.red', 'a restricted region', 'ZZ'],
  ])(
    'on %s, a caller in %s gets a mature model with no .com face neutrally',
    async (host, _, country) => {
      const named = await resource(host, country);
      expect(named).toMatchObject({ modelVersionName: 'V1', name: 'Checkpoint.safetensors' });
      expect(JSON.stringify(named)).not.toMatch(/red/i);
    }
  );

  it('control: on civitai.red, a caller in an unrestricted region gets the stored names', async () => {
    expect(await resource('civitai.red', 'US')).toMatchObject({
      modelName: 'Red title',
      modelVersionName: 'Red version',
      name: 'red_title_v1.safetensors',
    });
  });
});
