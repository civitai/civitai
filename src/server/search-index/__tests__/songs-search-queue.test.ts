import { beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { SearchIndexUpdateQueueAction } from '~/server/common/enums';
import { queueSongSearchUpdate } from '~/server/search-index/songs-search-queue';

// The semantic songs collection (event-engine's song domain) hears of song changes only through
// these Outbox rows; without them it stops updating and nothing else notices.
describe('song changes reach the semantic sync', () => {
  beforeEach(() => {
    dbMock.dbWrite.outbox.createMany.mockReset().mockResolvedValue({ count: 0 } as never);
    setEnv({ SEARCH_OUTBOX_FORWARD: ['Song'] });
  });

  const rows = () =>
    dbMock.dbWrite.outbox.createMany.mock.calls.flatMap(
      ([args]) => (args as { data: Record<string, unknown>[] }).data
    );

  it('writes one Song search.update row per song, once each', async () => {
    await queueSongSearchUpdate([5, 5, 6]);
    expect(rows()).toEqual([
      expect.objectContaining({ event: 'search.update', entityType: 'Song', entityId: 5 }),
      expect.objectContaining({ event: 'search.update', entityType: 'Song', entityId: 6 }),
    ]);
  });

  it('forwards a deleted song as a delete', async () => {
    await queueSongSearchUpdate([7], 'delete');
    expect(rows()).toEqual([
      expect.objectContaining({
        entityType: 'Song',
        entityId: 7,
        details: expect.objectContaining({ action: SearchIndexUpdateQueueAction.Delete }),
      }),
    ]);
  });
});
