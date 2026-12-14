import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';

/**
 * `collection.bulkSaveItems` adds a batch only to a collection the caller may write to; the
 * permission rule runs for real over the collection row. Ids are invented.
 */
const { bulkSaveItemsHandler } = await import('~/server/controllers/collection.controller');

const OWNER = 9;
const STRANGER = 77;
const COLLECTION = 7;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(dbMock.dbRead.$queryRaw).mockResolvedValue([
    {
      id: COLLECTION,
      read: 'Public',
      write: 'Private',
      userId: OWNER,
      type: 'Model',
      mode: null,
      collaborationDisabledAt: null,
      archivedAt: null,
      contributorPermissions: null,
      hasAcceptedSeat: false,
    },
  ] as never);
});

const addAs = (userId: number) =>
  bulkSaveItemsHandler({
    input: { collectionId: COLLECTION, modelIds: [1, 2, 3] },
    ctx: { user: { id: userId, isModerator: false }, features: {} } as never,
  });

describe('bulkSaveItemsHandler', () => {
  it("refuses a batch for someone else's collection and writes nothing", async () => {
    await expect(addAs(STRANGER)).rejects.toThrow(/permission to add items/);
    expect(dbMock.dbWrite.collectionItem.createMany).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
  });

  it("lets the collection's owner past the permission check (control)", async () => {
    // Nothing past the check is stubbed, so the save itself fails, but not on permission.
    const error = await addAs(OWNER).catch((caught: unknown) => caught);
    expect(String(error)).not.toMatch(/permission/);
  });
});
