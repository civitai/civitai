import { describe, it, expect, vi, beforeEach } from 'vitest';
import type * as RecipeRunner from '@civitai/db-queries/recipe-runner';

// The account path revokes run authorizations through Kysely; this suite has no runner table.
vi.mock('@civitai/db-queries/recipe-runner', async (importOriginal) => ({
  ...(await importOriginal<typeof RecipeRunner>()),
  revokeRunnerAuthorizations: vi.fn(async () => 0),
}));

/**
 * `remove-blocked-images` keys purely off `JobQueue` and `Image.updatedAt` — it carries no owner
 * and no `deletedAt` predicate. So a grace deletion that a moderator reverses on day 3 still
 * destroys every image row and S3 object on day 7 unless `restoreUser` disarms it. These tests
 * hold that wiring, and the ordering it depends on, in place — along with the boundary the
 * gallery reversal now sits behind: the account is restored once the transaction commits, and the
 * images come back on `restore-user-images` rather than inside the moderator's request.
 */
const { mockDisarm, mockUnblock, mockRecord, mockCount, mockCacheRefresh, mockQueueUpdate } =
  vi.hoisted(() => ({
    mockDisarm: vi.fn(() => 'disarm-statement'),
    mockUnblock: vi.fn(async () => ({ unblocked: 3, stillBlocked: 1, skipped: 0, drained: true })),
    mockRecord: vi.fn(async () => true),
    mockCount: vi.fn(async () => 0),
    mockCacheRefresh: vi.fn(async () => undefined),
    mockQueueUpdate: vi.fn(async () => undefined),
  }));

vi.mock('~/server/services/account-deletion-images', () => ({
  disarmAccountDeletionImagePurge: mockDisarm,
  lockAccountDeletionPendingDeletes: vi.fn(() => 'lock-statement'),
  releaseAccountDeletionPendingDeletes: vi.fn(() => 'release-statement'),
  unblockAccountDeletionImages: mockUnblock,
  recordPendingImageRestore: mockRecord,
  countPendingAccountDeletionImageRestores: mockCount,
}));
vi.mock('~/server/redis/caches', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, userBasicCache: { refresh: mockCacheRefresh } };
});
vi.mock('~/server/search-index', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, usersSearchIndex: { queueUpdate: mockQueueUpdate } };
});

import { restoreUser } from '~/server/services/user.service';
import { dbMock } from '~/__tests__/mocks/db.mock';

// `restoreUser` reaches only `dbWrite` on the path these tests drive — both `user.findFirst`
// calls, `user.update` and the `$transaction`. The old fixture aliased `dbRead` to the same
// object, so the read half was never exercised; naming `dbWrite` alone keeps the routing the
// tests already had, and a call that drifted onto the replica would now show up as a missing
// call rather than being absorbed by the alias.
//
// `$transaction` inherits the canonical default. The old fixture returned its argument array
// unchanged where the default resolves it with `Promise.all`; nothing here reads the return
// value, and the assertions below are on the argument the service passed in.
const mockDbWrite = dbMock.dbWrite;

const USER_ID = 7;

beforeEach(() => {
  vi.clearAllMocks();
  mockDbWrite.user.findFirst.mockImplementation(async ({ where }: { where: { id?: number } }) =>
    where.id === USER_ID
      ? { id: USER_ID, deletedAt: new Date('2026-07-28T00:00:00Z'), meta: {} }
      : null
  );
  mockDbWrite.user.update.mockResolvedValue({ id: USER_ID });
  mockDisarm.mockReturnValue('disarm-statement');
  mockRecord.mockResolvedValue(true);
  mockCount.mockResolvedValue(0);
});

const restore = () =>
  restoreUser({ id: USER_ID, username: 'back', email: 'back@x.com', restoreModels: false });

describe('restoreUser image recovery', () => {
  it('disarms the purge queue in the same statement batch that clears deletedAt', async () => {
    await restore();

    expect(mockDisarm).toHaveBeenCalledWith(USER_ID);
    const [batch] = mockDbWrite.$transaction.mock.calls[0];
    // Outside the batch, a crash between the two leaves a live account counting down to losing
    // every image it owns.
    expect(batch).toContain('disarm-statement');
    // The drain's queued deletes are lifted with it, for the same reason.
    expect(batch).toContain('release-statement');
    // Locked first, so the release reads everything committed before it.
    expect(batch.indexOf('lock-statement')).toBe(batch.indexOf('release-statement') - 1);
    expect(batch).toHaveLength(4);
  });

  it('hands the gallery to the job instead of walking it inside the request', async () => {
    mockCount.mockResolvedValue(4);

    await restore();

    // The largest account holds ~785K images; walking it here is latency the moderator pays for
    // an account that is already restored the moment the transaction above commits.
    expect(mockUnblock).not.toHaveBeenCalled();
    expect(mockRecord).toHaveBeenCalledWith(USER_ID);
  });

  it('reports the images that are still waiting to come back', async () => {
    mockCount.mockResolvedValue(4);

    const result = await restore();

    expect(mockCount).toHaveBeenCalledWith(USER_ID);
    expect(result.imagesPendingRestore).toBe(4);
  });

  it('leaves an account whose deletion hid nothing off the job worklist', async () => {
    mockCount.mockResolvedValue(0);

    const result = await restore();

    // An immediate-mode deletion writes no breadcrumbs, so queueing it buys a job pass that can
    // only find nothing.
    expect(mockRecord).not.toHaveBeenCalled();
    expect(result.imagesPendingRestore).toBe(0);
  });

  it('queues the account only after deletedAt is cleared, so the job gate sees the restore', async () => {
    mockCount.mockResolvedValue(4);
    const order: string[] = [];
    mockDbWrite.$transaction.mockImplementationOnce(async (ops: unknown[]) => {
      order.push('clear-deletedAt');
      return ops;
    });
    mockRecord.mockImplementationOnce(async () => {
      order.push('record');
      return true;
    });

    await restore();

    expect(order).toEqual(['clear-deletedAt', 'record']);
  });

  it('clears the recorded removal choice without dropping the rest of meta', async () => {
    mockDbWrite.user.findFirst.mockResolvedValueOnce({
      id: USER_ID,
      deletedAt: new Date('2026-07-28T00:00:00Z'),
      meta: {
        imageRemoval: 'grace',
        strikeFlaggedForReview: true,
        // Belongs to the deletion, not the account: a re-deleted account inheriting this would
        // start already backed off and alert as stuck long before it is.
        gdprStripeScrub: { attempts: 3, lastAttemptAt: '2020-01-01T00:00:00.000Z' },
      },
    });

    await restore();

    // Left set, a later re-delete that omits the field silently inherits the old choice.
    expect(mockDbWrite.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          deletedAt: null,
          meta: { strikeFlaggedForReview: true },
        }),
      })
    );
  });

  it('withdraws an app-data removal the job has not reached yet', async () => {
    mockDbWrite.user.findFirst.mockResolvedValueOnce({
      id: USER_ID,
      deletedAt: new Date('2026-07-28T00:00:00Z'),
      meta: { appDataRemoval: 'requested', strikeFlaggedForReview: true },
    });

    await restore();

    // The request belongs to the deletion it came with, like the removal choice above.
    expect(mockDbWrite.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ deletedAt: null, meta: { strikeFlaggedForReview: true } }),
      })
    );
  });

  it('refuses an account that is not deleted before touching any image state', async () => {
    mockDbWrite.user.findFirst.mockResolvedValueOnce({ id: USER_ID, deletedAt: null, meta: {} });

    await expect(restore()).rejects.toThrow();
    expect(mockDisarm).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
  });
});
