import { beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { getFreshTreesCollectionId } from '~/server/events/tree-farm/line.service';

/**
 * The public Fresh Trees read must never create the collection or write its cache key. The ship
 * path trusts that key as read from the primary and inserts CollectionItems under it, so a replica
 * read written back could point ships at a deleted collection. To whoever wants to add caching
 * here: use a separate miss key, never this one.
 */
describe('getFreshTreesCollectionId (reader)', () => {
  beforeEach(() => {
    redisMock.redis.get.mockResolvedValue(null as never);
  });

  it('returns null before the first ship, creating nothing and caching nothing', async () => {
    dbMock.dbRead.collection.findFirst.mockResolvedValue(null as never);

    expect(await getFreshTreesCollectionId()).toBeNull();
    expect(dbMock.dbWrite.collection.create).not.toHaveBeenCalled();
    expect(redisMock.redis.set).not.toHaveBeenCalled();
  });

  it('returns the collection id once it exists, without writing the ship path cache key', async () => {
    dbMock.dbRead.collection.findFirst.mockResolvedValue({ id: 42 } as never);

    expect(await getFreshTreesCollectionId()).toBe(42);
    expect(redisMock.redis.set).not.toHaveBeenCalled();
  });
});
