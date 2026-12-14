import { Prisma } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { CollectionItemStatus } from '~/shared/utils/prisma/enums';

/**
 * Rejecting an entry you added yourself removes it; rejecting someone else's entry keeps it as
 * REJECTED. An auto-featured row stays a tombstone. Ids are invented.
 */

const { updateCollectionItemsStatus } = await import('~/server/services/collection.service');

const COLLECTION_ID = 10;
const OWNER = 9;
const SUBMITTER = 42;
const OWN_ITEM = 1;
const SUBMITTED_ITEM = 2;
const AUTO_FEATURED_ITEM = 3;

const row = (
  id: number,
  addedById: number,
  note: string | null = null,
  status: CollectionItemStatus = CollectionItemStatus.ACCEPTED
) => ({
  id,
  addedById,
  note,
  status,
  rejectionReason: null,
  rejectionDetail: null,
  imageId: id + 100,
  articleId: null,
  modelId: null,
  postId: null,
});

const ROWS = [
  row(OWN_ITEM, OWNER),
  // Already rejected with no reason, so re-rejecting it sends the submitter nothing.
  row(SUBMITTED_ITEM, SUBMITTER, null, CollectionItemStatus.REJECTED),
  // The auto-feature user owns this collection and added the row.
  row(AUTO_FEATURED_ITEM, OWNER, 'auto-featured:500'),
];

let updatedIds: number[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  updatedIds = [];
  dbMock.dbWrite.collection.findUnique.mockResolvedValue({
    id: COLLECTION_ID,
    type: 'Image',
    mode: null,
    name: 'Mine',
    metadata: {},
  } as never);
  dbMock.dbRead.$queryRaw.mockImplementation((async (strings: string[], ...values: unknown[]) => {
    const sql = Prisma.sql(strings, ...(values as never[]));
    if (!sql.text.includes('FROM "Collection" c')) return [];
    return [
      {
        id: COLLECTION_ID,
        read: 'Private',
        write: 'Private',
        userId: OWNER,
        type: 'Image',
        mode: null,
        collaborationDisabledAt: null,
        archivedAt: null,
        contributorPermissions: null,
        hasAcceptedSeat: false,
      },
    ];
  }) as never);
  dbMock.dbWrite.$queryRaw.mockImplementation((async (strings: string[], ...values: unknown[]) => {
    const sql = Prisma.sql(strings, ...(values as never[]));
    if (!sql.text.includes('UPDATE "CollectionItem"')) return [];
    const ids = values.find((v) => Array.isArray((v as { values?: unknown })?.values)) as {
      values: number[];
    };
    updatedIds = ids.values;
    return ids.values.map((id) => ({ id }));
  }) as never);
  dbMock.dbRead.user.findFirst.mockResolvedValue({ id: OWNER } as never);
});

const reject = (ids: number[], rows = ROWS) => {
  dbMock.dbWrite.collectionItem.findMany.mockResolvedValue(
    rows.filter((r) => ids.includes(r.id)) as never
  );
  return updateCollectionItemsStatus({
    input: {
      collectionId: COLLECTION_ID,
      collectionItemIds: ids,
      status: CollectionItemStatus.REJECTED,
    },
    userId: OWNER,
  });
};

const deletedIds = () =>
  dbMock.dbWrite.collectionItem.deleteMany.mock.calls.map(
    ([args]) => (args as { where: { id: { in: number[] } } }).where.id.in
  );

describe('updateCollectionItemsStatus, rejecting', () => {
  it('removes an entry the reviewer added and rejects the rest', async () => {
    await reject([OWN_ITEM, SUBMITTED_ITEM, AUTO_FEATURED_ITEM]);

    expect(deletedIds()).toEqual([[OWN_ITEM]]);
    expect(dbMock.dbWrite.collectionItem.deleteMany.mock.calls[0][0]).toMatchObject({
      where: { collectionId: COLLECTION_ID, addedById: OWNER },
    });
    expect(updatedIds).toEqual([SUBMITTED_ITEM, AUTO_FEATURED_ITEM]);
  });

  it("keeps someone else's entry as REJECTED (control)", async () => {
    await reject([SUBMITTED_ITEM]);

    expect(dbMock.dbWrite.collectionItem.deleteMany).not.toHaveBeenCalled();
    expect(updatedIds).toEqual([SUBMITTED_ITEM]);
  });

  it('keeps your own contest entry as REJECTED', async () => {
    dbMock.dbWrite.collection.findUnique.mockResolvedValue({
      id: COLLECTION_ID,
      type: 'Image',
      mode: 'Contest',
      name: 'Contest',
      metadata: {},
    } as never);
    await reject([OWN_ITEM]);

    expect(dbMock.dbWrite.collectionItem.deleteMany).not.toHaveBeenCalled();
    expect(updatedIds).toEqual([OWN_ITEM]);
  });

  it('writes no status when every entry was removed', async () => {
    await reject([OWN_ITEM]);

    expect(deletedIds()).toEqual([[OWN_ITEM]]);
    expect(updatedIds).toEqual([]);
  });
});
