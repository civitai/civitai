import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as BuzzService from '~/server/services/buzz.service';
import type * as CrucibleEntryAccepted from '~/server/services/crucible-entry-accepted';
import type * as PostService from '~/server/services/post.service';
import { dbMock, loggingMock } from '~/__tests__/mocks';

const refundMultiAccountTransaction = vi.fn();
const afterPostsPublish = vi.fn();
const revokeCrucibleEntry = vi.fn();

vi.mock('~/server/services/crucible-entry-accepted', async (importOriginal) => ({
  ...(await importOriginal<typeof CrucibleEntryAccepted>()),
  revokeCrucibleEntry,
}));

vi.mock('~/server/services/post.service', async (importOriginal) => ({
  ...(await importOriginal<typeof PostService>()),
  afterPostsPublish,
}));

const { syncReviewsOfMovedPosts } = vi.hoisted(() => ({ syncReviewsOfMovedPosts: vi.fn() }));
vi.mock('~/server/services/resourceReview.visibility', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  syncReviewsOfMovedPosts,
}));

vi.mock('~/server/services/buzz.service', async (importOriginal) => ({
  ...(await importOriginal<typeof BuzzService>()),
  refundMultiAccountTransaction,
}));

const { withdrawCrucibleEntry } = await import('~/server/services/crucible.service');

const ENTRANT = 42;
const withdraw = (userId = ENTRANT) => withdrawCrucibleEntry({ entryId: 5, userId });

const findEntry = dbMock.dbWrite.crucibleEntry.findUnique;
// Its own client, so a statement that should run inside the transaction can't pass outside it.
const tx = { $queryRaw: vi.fn(), $executeRaw: vi.fn(), crucibleEntry: { updateMany: vi.fn() } };
const lockCrucible = tx.$queryRaw;
const updateEntries = tx.crucibleEntry.updateMany;
const markPost = tx.$executeRaw;

const lockSql = () => {
  const [strings] = lockCrucible.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
  return strings.join('?').replace(/\s+/g, ' ').trim();
};

beforeEach(() => {
  vi.clearAllMocks();
  findEntry.mockResolvedValue({ crucibleId: 7, userId: ENTRANT, imageId: 70 });
  dbMock.dbWrite.$transaction.mockImplementation(async (fn: (client: typeof tx) => unknown) =>
    fn(tx)
  );
  lockCrucible.mockResolvedValue([{ id: 7 }]);
  updateEntries.mockResolvedValue({ count: 1 });
  afterPostsPublish.mockResolvedValue(undefined);
  markPost.mockResolvedValue(1);
});

describe('withdrawCrucibleEntry', () => {
  it("leaves the entry's scheduled post for the crucible's end, marked so the end can find it", async () => {
    await withdraw();

    // What the mark does is pinned against Postgres in crucible-takedown.sql.behavior.test.ts.
    expect(markPost).toHaveBeenCalledTimes(1);
    expect(updateEntries.mock.invocationCallOrder[0]).toBeLessThan(
      markPost.mock.invocationCallOrder[0]
    );
    expect(dbMock.dbWrite.$queryRaw).not.toHaveBeenCalled();
    expect(afterPostsPublish).not.toHaveBeenCalled();
    expect(syncReviewsOfMovedPosts).not.toHaveBeenCalled();
  });

  it('detaches the image under the crucible row lock, keeping the row and its fee', async () => {
    const result = await withdraw();

    expect(lockSql()).toBe(
      'SELECT id FROM "Crucible" WHERE id = ? AND status = ?::"CrucibleStatus" AND ("endAt" IS NULL OR "endAt" > statement_timestamp()) FOR UPDATE'
    );
    expect(updateEntries).toHaveBeenCalledWith({
      where: { id: 5, userId: ENTRANT, imageId: { not: null } },
      data: { imageId: null },
    });
    expect(lockCrucible.mock.invocationCallOrder[0]).toBeLessThan(
      updateEntries.mock.invocationCallOrder[0]
    );
    expect(dbMock.dbWrite.crucibleEntry.delete).not.toHaveBeenCalled();
    expect(refundMultiAccountTransaction).not.toHaveBeenCalled();
    expect(result).toEqual({ entryId: 5, crucibleId: 7 });
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'crucible-entry-withdrawn', entryId: 5, imageId: 70 })
    );
  });

  it('takes the withdrawn entry back from whatever accepted it, and only once it is withdrawn', async () => {
    await withdraw();
    expect(revokeCrucibleEntry).toHaveBeenCalledTimes(1);
    expect(revokeCrucibleEntry).toHaveBeenCalledWith({
      entryId: 5,
      crucibleId: 7,
      userId: ENTRANT,
    });

    revokeCrucibleEntry.mockClear();
    lockCrucible.mockResolvedValue([]);
    await expect(withdraw()).rejects.toThrow(/only be removed while the crucible is running/);
    expect(revokeCrucibleEntry).not.toHaveBeenCalled();
  });

  it("refuses someone else's entry as not found", async () => {
    await expect(withdraw(99)).rejects.toThrow('Entry not found');
    expect(dbMock.dbWrite.$transaction).not.toHaveBeenCalled();
  });

  it('refuses an entry that was already withdrawn', async () => {
    findEntry.mockResolvedValue({ crucibleId: 7, userId: ENTRANT, imageId: null });

    await expect(withdraw()).rejects.toThrow('Entry not found');
    expect(dbMock.dbWrite.$transaction).not.toHaveBeenCalled();
  });

  it('refuses once the crucible is no longer running', async () => {
    lockCrucible.mockResolvedValue([]);

    await expect(withdraw()).rejects.toThrow(/only be removed while the crucible is running/);
    expect(updateEntries).not.toHaveBeenCalled();
    expect(markPost).not.toHaveBeenCalled();
  });

  it('reports not found when a concurrent withdraw got there first', async () => {
    updateEntries.mockResolvedValue({ count: 0 });

    await expect(withdraw()).rejects.toThrow('Entry not found');
    expect(markPost).not.toHaveBeenCalled();
    expect(loggingMock.logToAxiom).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: 'crucible-entry-withdrawn' })
    );
  });
});
