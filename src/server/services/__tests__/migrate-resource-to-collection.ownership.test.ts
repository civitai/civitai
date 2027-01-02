import type { Prisma } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { getHeldGalleryLevel, migrateResourceToCollection } from '~/server/services/model.service';
import { recordedOwnership } from './model-ownership-db';
import { installAirCodec } from '~/__tests__/mocks/air-codec';
import { setEnv } from '~/__tests__/mocks/env.mock';
import type * as DbHelpers from '~/server/db/db-helpers';

vi.mock('~/server/db/db-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof DbHelpers>()),
  getCurrentLSN: vi.fn(async () => '0/ABC'),
}));

/**
 * Splitting a model into a collection creates one model per extra version. Each new model records its
 * owner as its first, in the same transaction, so the history still names it after a transfer.
 */

const OWNER = 7;

const published = (id: number) => ({ id, name: `v${id}`, status: 'Published', nsfwLevel: 1 });

/** The model 1 being split, with three published versions, and the writes the split makes. */
function stubSplit(name = 'Model') {
  vi.mocked(dbMock.dbRead.model.findUnique).mockResolvedValue({
    id: 1,
    name,
    userId: OWNER,
    status: 'Published',
    locked: false,
    mode: null,
    tosViolation: false,
    nsfw: false,
    nsfwLevel: 1,
    meta: {},
    gallerySettings: null,
    modelVersions: [published(10), published(11), published(12)],
    tagsOnModels: [],
    licenses: [],
    resourceReviews: [],
  } as never);
  let created = 100;
  vi.mocked(dbMock.dbWrite.model.create).mockImplementation((async () => ({
    id: ++created,
  })) as never);
  vi.mocked(dbMock.dbWrite.collection.create).mockResolvedValue({ id: 5 } as never);
  vi.mocked(dbMock.dbWrite.$transaction).mockImplementationOnce((async (
    fn: (client: unknown) => unknown
  ) => fn(dbMock.dbWrite)) as never);
}

describe('migrateResourceToCollection', () => {
  it('looks up the model of each version it moves afresh', async () => {
    installFakeCacheRedis();
    stubSplit();
    vi.mocked(dbMock.dbRead.model.findFirst).mockResolvedValue({
      id: 1,
      userId: OWNER,
      minor: false,
      sfwOnly: false,
      gallerySettings: null,
    } as never);
    vi.mocked(dbMock.dbWrite.model.update).mockResolvedValue({ id: 1, userId: OWNER } as never);
    const lookup = vi.mocked(dbMock.dbRead.modelVersion.findMany);
    lookup.mockResolvedValue([{ id: 11, modelId: 1 }] as never);
    await getHeldGalleryLevel({ modelVersionId: 11 });
    await getHeldGalleryLevel({ modelVersionId: 11 });
    expect(lookup).toHaveBeenCalledTimes(1);

    await migrateResourceToCollection({ id: 1, collectionName: 'c' } as never);
    lookup.mockClear();
    await getHeldGalleryLevel({ modelVersionId: 11 });

    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('looks the moved versions up again after a lagging read re-caches them', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    try {
      installFakeCacheRedis();
      stubSplit();
      vi.mocked(dbMock.dbRead.model.findFirst).mockResolvedValue({
        id: 1,
        userId: OWNER,
        minor: false,
        sfwOnly: false,
        gallerySettings: null,
      } as never);
      vi.mocked(dbMock.dbWrite.model.update).mockResolvedValue({ id: 1, userId: OWNER } as never);
      const lookup = vi.mocked(dbMock.dbRead.modelVersion.findMany);
      lookup.mockResolvedValue([{ id: 11, modelId: 1 }] as never);

      await migrateResourceToCollection({ id: 1, collectionName: 'c' } as never);
      await vi.advanceTimersByTimeAsync(3_000);
      lookup.mockClear();
      await getHeldGalleryLevel({ modelVersionId: 11 });
      await getHeldGalleryLevel({ modelVersionId: 11 });
      expect(lookup).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(3_000);
      await getHeldGalleryLevel({ modelVersionId: 11 });

      expect(lookup).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('records the owner of every model it creates, in its transaction', async () => {
    vi.mocked(dbMock.dbRead.model.findUnique).mockResolvedValue({
      id: 1,
      name: 'Model',
      userId: OWNER,
      status: 'Published',
      locked: false,
      mode: null,
      tosViolation: false,
      nsfw: false,
      nsfwLevel: 1,
      meta: {},
      gallerySettings: null,
      modelVersions: [published(10), published(11), published(12)],
      tagsOnModels: [],
      licenses: [],
      resourceReviews: [],
    } as never);
    let created = 100;
    vi.mocked(dbMock.dbWrite.model.create).mockImplementation((async () => ({
      id: ++created,
    })) as never);
    vi.mocked(dbMock.dbWrite.collection.create).mockResolvedValue({ id: 5 } as never);
    // A distinct client with its own raw writer, so a write on dbWrite would not pass for one on it.
    const txExecuteRaw = vi.fn(async () => 1);
    const tx = new Proxy(dbMock.dbWrite, {
      get: (target, key) =>
        key === '$executeRaw' ? txExecuteRaw : (target as Record<string | symbol, unknown>)[key],
    });
    vi.mocked(dbMock.dbWrite.$transaction).mockImplementationOnce((async (
      fn: (client: unknown) => unknown
    ) => fn(tx)) as never);

    // What follows the commit (caches, search) is not under test.
    await migrateResourceToCollection({ id: 1, collectionName: 'c' } as never).catch(
      () => undefined
    );

    const statements = (txExecuteRaw.mock.calls as unknown as [Prisma.Sql][])
      .map(([sql]) => sql)
      .filter((sql) => sql.text.includes('"ModelOwnership"'));
    const rows = await recordedOwnership(
      [
        [1, OWNER],
        [101, OWNER],
        [102, OWNER],
      ],
      statements
    );
    expect(rows).toEqual([
      { modelId: 101, userId: OWNER, reason: 'create', actorId: null },
      { modelId: 102, userId: OWNER, reason: 'create', actorId: null },
    ]);
  });

  it('keeps every name it builds within the 150-character cap', async () => {
    installFakeCacheRedis();
    const longName = 'm'.repeat(148);
    stubSplit(longName);
    vi.mocked(dbMock.dbWrite.model.create).mockClear();
    vi.mocked(dbMock.dbWrite.model.update).mockClear();
    vi.mocked(dbMock.dbRead.model.findFirst).mockResolvedValue({
      id: 1,
      userId: OWNER,
      minor: false,
      sfwOnly: false,
      gallerySettings: null,
    } as never);
    vi.mocked(dbMock.dbWrite.model.update).mockResolvedValue({ id: 1, userId: OWNER } as never);

    await migrateResourceToCollection({ id: 1, collectionName: 'c' } as never);

    const names = [
      ...vi.mocked(dbMock.dbWrite.model.create).mock.calls,
      ...vi.mocked(dbMock.dbWrite.model.update).mock.calls,
    ]
      .map(([args]) => (args as { data: { name?: string } }).data.name)
      .filter((name) => name !== undefined);
    expect(names.map((name) => name.length)).toEqual([150, 150, 150]);
    expect(names[0]).toBe(`${'m'.repeat(148)} -`);
  });
});

describe('migrateResourceToCollection and the orchestrator cache', () => {
  let restoreAirStub: (() => void) | undefined;
  afterEach(() => {
    restoreAirStub?.();
    vi.unstubAllGlobals();
  });
  it('evicts each moved version under the model id it had before the move', async () => {
    installFakeCacheRedis();
    stubSplit();
    restoreAirStub = installAirCodec();
    setEnv({
      ORCHESTRATOR_ENDPOINT: 'https://orchestrator.test',
      ORCHESTRATOR_ACCESS_TOKEN: 'tok',
    });
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      status: 204,
      statusText: 'No Content',
    }));
    vi.stubGlobal('fetch', fetchMock);
    // The model id as stored at the time: the moved versions belong to new models once created.
    const createsBefore = vi.mocked(dbMock.dbWrite.model.create).mock.calls.length;
    vi.mocked(dbMock.dbWrite.modelVersion.findMany).mockImplementation((async (args: {
      where?: { id?: { in?: number[] } };
    }) =>
      (args?.where?.id?.in ?? []).map((id) => ({
        id,
        baseModel: 'SDXL 1.0',
        model: {
          id:
            vi.mocked(dbMock.dbWrite.model.create).mock.calls.length > createsBefore ? 100 + id : 1,
          type: 'LORA',
        },
        files: [],
      }))) as never);

    await migrateResourceToCollection({ id: 1, collectionName: 'c' } as never);

    const deleted = fetchMock.mock.calls
      .filter(([, init]) => (init as RequestInit | undefined)?.method === 'DELETE')
      .map(([url]) => decodeURIComponent(new URL(url as string).pathname.split('/').pop()!));
    expect(deleted).toEqual(
      expect.arrayContaining(['urn:air:sdxl:lora:civitai:1@11', 'urn:air:sdxl:lora:civitai:1@12'])
    );
  });
});
