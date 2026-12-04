import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';

/**
 * A collection becomes a profile folder only through createFolder, and a folder's storage is fixed:
 * mode Folder, no type, private write, Unsearchable. The upsert input cannot make a folder or turn
 * a collection into one: a member's mode is dropped, and a moderator's mode Folder is refused.
 */

const { upsertCollection, createFolder } = await import('~/server/services/collection.service');

const OWNER = 5;

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.dbWrite.collection.create.mockResolvedValue({
    id: 1,
    image: null,
    name: 'n',
    description: null,
    read: 'Public',
    write: 'Private',
    availability: 'Unsearchable',
    userId: OWNER,
    mode: 'Folder',
  } as never);
});

const createData = () =>
  (dbMock.dbWrite.collection.create.mock.calls[0][0] as { data: Record<string, unknown> }).data;

describe('creating a folder', () => {
  it("drops mode Folder from a member's collection input", async () => {
    await upsertCollection({
      input: { userId: OWNER, name: 'n', type: 'Model', mode: 'Folder', ownerView: true } as never,
    });
    expect(createData().mode).not.toBe('Folder');
  });

  it("refuses mode Folder from a moderator's collection input", async () => {
    await expect(
      upsertCollection({
        input: {
          userId: OWNER,
          isModerator: true,
          name: 'n',
          type: 'Model',
          mode: 'Folder',
          ownerView: true,
        } as never,
      })
    ).rejects.toThrow(/created from your profile/);
    expect(dbMock.dbWrite.collection.create).not.toHaveBeenCalled();
  });

  it('stores a folder untyped, private-write and unsearchable, whatever the input says', async () => {
    await upsertCollection({
      input: {
        userId: OWNER,
        name: 'n',
        type: 'Image',
        write: 'Public',
        read: 'Unlisted',
        asFolder: true,
        ownerView: true,
      } as never,
    });
    expect(createData()).toMatchObject({
      mode: 'Folder',
      type: null,
      write: 'Private',
      availability: 'Unsearchable',
      read: 'Unlisted',
    });
  });
});

describe('editing', () => {
  beforeEach(() => {
    // getUserCollectionPermissionsById: the caller owns and manages a plain collection.
    dbMock.dbRead.$queryRaw.mockResolvedValue([
      {
        id: 20,
        read: 'Public',
        write: 'Private',
        userId: OWNER,
        type: null,
        mode: null,
        contributorPermissions: ['MANAGE', 'ADD', 'VIEW'],
        collaborationDisabledAt: null,
      },
    ] as never);
    dbMock.dbWrite.collection.findUnique.mockResolvedValue({
      id: 20,
      name: 'n',
      description: null,
      read: 'Public',
      write: 'Private',
      availability: 'Public',
      mode: null,
      metadata: {},
      userId: OWNER,
      image: null,
    } as never);
  });

  it('refuses a moderator turning a collection into a folder', async () => {
    await expect(
      upsertCollection({
        input: {
          id: 20,
          userId: OWNER,
          isModerator: true,
          name: 'n',
          type: 'Model',
          mode: 'Folder',
          ownerView: true,
        } as never,
      })
    ).rejects.toThrow(/created from your profile/);
    expect(dbMock.dbWrite.collection.update).not.toHaveBeenCalled();
  });
});

describe('createFolder', () => {
  const create = () => createFolder({ userId: OWNER, name: 'n', read: 'Public', ownerView: true });

  it('creates a folder while the owner is under the cap', async () => {
    dbMock.dbWrite.collection.count.mockResolvedValue(99 as never);
    await create();
    expect(createData()).toMatchObject({ mode: 'Folder', user: { connect: { id: OWNER } } });
  });

  it('refuses the 101st folder and creates nothing', async () => {
    dbMock.dbWrite.collection.count.mockResolvedValue(100 as never);
    await expect(create()).rejects.toThrow(/up to 100 folders/);
    expect(dbMock.dbWrite.collection.create).not.toHaveBeenCalled();
  });

  it('refuses, creating nothing, while another create for the same owner holds the lock', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(redisMock.redis.set).mockResolvedValue(null as never);
      const pending = create();
      const outcome = expect(pending).rejects.toThrow(/still being created/);
      await vi.runAllTimersAsync();
      await outcome;
      expect(dbMock.dbWrite.collection.create).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
