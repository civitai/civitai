import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import type * as FliptClient from '~/server/flipt/client';

/**
 * The Folders tab count (#12403). A visitor's tab lists the Public folders not hidden in a row, and
 * the cached count says as much; the owner's and a moderator's tab lists every folder, so theirs
 * counts every folder (getProfileFolders).
 */

vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: async () => false,
}));

const { getUserContentOverview } = await import('~/server/services/user-profile.service');

const OWNER = 880_017;
const VISITOR = 880_031;
const VISIBLE_FOLDERS = 2;
// The owner's collections: five folders (any privacy) and two that are not folders.
const COLLECTIONS: Record<string, unknown>[] = [
  ...['Public', 'Public', 'Public', 'Unlisted', 'Private'].map((read) => ({
    userId: OWNER,
    mode: 'Folder',
    read,
  })),
  { userId: OWNER, mode: null, read: 'Public' },
  { userId: OWNER, mode: 'Bookmark', read: 'Private' },
];
const ALL_FOLDERS = 5;

beforeEach(() => {
  vi.clearAllMocks();
  installFakeCacheRedis();
  // Only the folder counter answers; every other counter is zero.
  const respond = async (first: unknown, ...values: unknown[]) => {
    const sql = Array.isArray(first) ? first.join('?') : '';
    if (!sql.includes('"folderCount"')) return [];
    return values.includes(OWNER) ? [{ id: OWNER, folderCount: VISIBLE_FOLDERS }] : [];
  };
  dbMock.dbRead.$queryRaw.mockImplementation(respond as never);
  dbMock.dbWrite.$queryRaw.mockImplementation(respond as never);
  dbMock.dbRead.collection.count.mockImplementation(
    (async ({ where }: never) =>
      COLLECTIONS.filter((row) =>
        Object.entries(where as Record<string, unknown>).every(([key, value]) => row[key] === value)
      ).length) as never
  );
});

describe('getUserContentOverview: folderCount', () => {
  it('counts what a visitor sees for a visitor and a signed-out viewer', async () => {
    for (const viewerId of [VISITOR, undefined]) {
      const overview = await getUserContentOverview({ userId: OWNER, viewerId });
      expect(overview?.folderCount).toBe(VISIBLE_FOLDERS);
    }
  });

  it('counts every folder for the owner', async () => {
    const overview = await getUserContentOverview({ userId: OWNER, viewerId: OWNER });
    expect(overview?.folderCount).toBe(ALL_FOLDERS);
  });

  it('counts every folder for a moderator', async () => {
    const overview = await getUserContentOverview({
      userId: OWNER,
      viewerId: VISITOR,
      isModerator: true,
    });
    expect(overview?.folderCount).toBe(ALL_FOLDERS);
  });
});
