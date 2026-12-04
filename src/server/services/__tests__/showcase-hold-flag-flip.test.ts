import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { sfwBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';

const { getHeldGalleryLevel, getShowcaseHeldLevels } = await import(
  '~/server/services/model.service'
);
const { bustModelGallerySettings } = await import(
  '~/server/services/creator-gallery-hidden-users.service'
);

const MODEL = 5;
const VERSION = 50;

/** The model row as each database has it: the replica can be behind the primary. */
const rows = { primary: { sfwOnly: false }, replica: { sfwOnly: false } };
const row = (flags: { sfwOnly: boolean }) => ({
  id: MODEL,
  userId: 9,
  minor: false,
  ...flags,
  gallerySettings: { level: 31 },
});

beforeEach(() => {
  vi.clearAllMocks();
  installFakeCacheRedis();
  rows.primary = { sfwOnly: false };
  rows.replica = { sfwOnly: false };
  dbMock.dbWrite.model.findFirst.mockImplementation((async () => row(rows.primary)) as never);
  dbMock.dbRead.model.findFirst.mockImplementation((async () => row(rows.replica)) as never);
});

/** A moderator flags the model SFW-only; the replica has not caught up when the next request lands. */
async function flagSfwOnly() {
  rows.primary = { sfwOnly: true };
  await bustModelGallerySettings([MODEL]);
}

describe('a flag flip holds the showcase on the next request', () => {
  it('holds a model whose unheld settings were cached before the flag, on a lagging replica', async () => {
    // A request before the flag caches the model as unheld.
    expect((await getShowcaseHeldLevels([{ modelId: MODEL }])).has(MODEL)).toBe(false);

    await flagSfwOnly();

    expect((await getShowcaseHeldLevels([{ modelId: MODEL }])).get(MODEL)).toBe(
      sfwBrowsingLevelsFlag
    );
  });
});

describe('a version the replica has not caught up on', () => {
  it('holds a page of versions by the model the primary has the version on', async () => {
    rows.primary = { sfwOnly: true };
    rows.replica = { sfwOnly: true };
    dbMock.dbRead.modelVersion.findMany.mockResolvedValue([] as never);
    dbMock.dbWrite.modelVersion.findMany.mockResolvedValue([
      { id: VERSION, modelId: MODEL },
    ] as never);

    expect(await getHeldGalleryLevel({ modelVersionIds: [VERSION] })).toBe(sfwBrowsingLevelsFlag);
  });
});
