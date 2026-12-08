import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { ModelVersionFlag } from '~/shared/constants/model-version-flags.constants';

/**
 * The locked set is cached. A file added to a weights-locked version must be locked from the
 * moment it exists, not once that cache expires.
 */

import { createFile } from '~/server/services/model-file.service';
import {
  bustWeightsLockedStorageKeys,
  isWeightsLockedStorageKey,
} from '~/server/services/weights-lock.service';

const VERSION = 5;
const OLD = 'https://bucket.example.invalid/modelVersion/5/old.safetensors';
const NEW = 'https://bucket.example.invalid/modelVersion/5/new.safetensors';

let stored: string[];

beforeEach(() => {
  vi.clearAllMocks();
  installFakeCacheRedis();
  stored = [OLD];
  dbMock.dbRead.$queryRaw.mockImplementation((async () => stored.map((url) => ({ url }))) as never);
  dbMock.dbWrite.modelFile.create.mockImplementation((async ({
    data,
  }: {
    data: { url: string };
  }) => {
    stored.push(data.url);
    return { id: 2 };
  }) as never);
});

const addFile = (flags: number) => {
  dbMock.dbWrite.modelVersion.findFirst.mockResolvedValue({ id: VERSION, flags } as never);
  dbMock.dbWrite.modelVersion.findUnique.mockResolvedValue({ flags } as never);
  return createFile({
    name: 'new.safetensors',
    url: NEW,
    sizeKB: 1,
    type: 'Model',
    modelVersionId: VERSION,
    select: { id: true },
    userId: 1,
    isModerator: true,
  });
};

describe('a file added to a weights-locked version', () => {
  it('is locked as soon as it is created', async () => {
    // The locked set is read, and cached, before the file exists.
    expect(await isWeightsLockedStorageKey(NEW)).toBe(false);

    await addFile(ModelVersionFlag.WeightsLocked);

    expect(await isWeightsLockedStorageKey(NEW)).toBe(true);
  });

  it('leaves the cached set alone when the version is not locked', async () => {
    await isWeightsLockedStorageKey(OLD);
    await addFile(0);
    await isWeightsLockedStorageKey(OLD);

    expect(dbMock.dbRead.$queryRaw).toHaveBeenCalledTimes(1);
  });
});

describe('a lock change during a refresh of the cached set', () => {
  it('is not undone by the refresh that read the set before it', async () => {
    // A refresh reads the set before the lock commits, and writes it after.
    let finishStaleRead!: () => void;
    dbMock.dbRead.$queryRaw.mockImplementationOnce((() => {
      const before = stored.map((url) => ({ url }));
      return new Promise((resolve) => (finishStaleRead = () => resolve(before)));
    }) as never);
    const staleRefresh = isWeightsLockedStorageKey(NEW);
    await vi.waitFor(() => expect(finishStaleRead).toBeDefined());

    stored.push(NEW);
    await bustWeightsLockedStorageKeys();
    finishStaleRead();
    expect(await staleRefresh).toBe(false);

    expect(await isWeightsLockedStorageKey(NEW)).toBe(true);
  });
});
