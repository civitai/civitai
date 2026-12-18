import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';

// The add-to-collection lookup answers who added the item per collection: the owner and managers
// see every adder, anyone else only their own.

const { getUserCollectionItemsByItem } = await import('~/server/services/collection.service');

const COLLECTION_ID = 7;
const OWNER = 1;
const CONTRIBUTOR = 3;
const OTHER_ADDER = 4;

let contributorPermissions: string[] | null = null;
const collectionOwner = OWNER;

// The picker's collection list is one tagged-template call around a Prisma.Sql union, so its text is
// in the values; the permission read is a plain statement.
const route = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
  const sql = [strings.join('?'), ...values.map((v) => (v as { sql?: string })?.sql ?? '')].join(
    ' '
  );
  if (sql.includes('"contributorPermissions"'))
    return [
      {
        id: COLLECTION_ID,
        read: 'Public',
        write: 'Public',
        userId: collectionOwner,
        type: 'Image',
        mode: null,
        contributorPermissions,
        collaborationDisabledAt: null,
        archivedAt: null,
        hasAcceptedSeat: false,
      },
    ];
  if (sql.includes('FROM "Collection" c'))
    return [{ id: COLLECTION_ID, userId: collectionOwner, read: 'Public', type: 'Image' }];
  return [];
}) as never;

beforeEach(() => {
  for (const db of [dbMock.dbRead, dbMock.dbWrite]) {
    vi.mocked(db.$queryRaw).mockImplementation(route);
    vi.mocked(db.collectionItem.findMany).mockResolvedValue([
      { collectionId: COLLECTION_ID, addedById: OTHER_ADDER, tagId: null, collection: {} },
      { collectionId: COLLECTION_ID, addedById: CONTRIBUTOR, tagId: null, collection: {} },
    ] as never);
  }
});

async function adders(userId: number, perms: string[] | null) {
  contributorPermissions = perms;
  const items = await getUserCollectionItemsByItem({ input: { userId, imageId: 5 } as never });
  return items.map((i) => i.addedById);
}

describe('the add-to-collection lookup answers who added the item', () => {
  it('to the owner, for every item', async () => {
    expect(await adders(OWNER, null)).toEqual([OTHER_ADDER, CONTRIBUTOR]);
  });

  it('to a manager, for every item', async () => {
    expect(await adders(6, ['ADD', 'MANAGE'])).toEqual([OTHER_ADDER, CONTRIBUTOR]);
  });

  it('to a contributor who may add, only for their own item', async () => {
    expect(await adders(CONTRIBUTOR, ['ADD'])).toEqual([null, CONTRIBUTOR]);
  });
});
