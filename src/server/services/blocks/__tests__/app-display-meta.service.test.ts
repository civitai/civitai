import { beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { getAppDisplayMeta } from '~/server/services/blocks/app-display-meta.service';

/**
 * The revenue cards' names and icons. ONE query for any number of apps (the cards used to
 * print the raw id because nothing looked the app up at all), and a card for every id even
 * when its row is missing.
 */
describe('getAppDisplayMeta', () => {
  beforeEach(() => {
    dbMock.dbRead.appBlock.findMany.mockReset();
  });

  it('looks every app up in ONE batched query, deduplicated', async () => {
    dbMock.dbRead.appBlock.findMany.mockResolvedValue([]);
    await getAppDisplayMeta(['apb_a', 'apb_b', 'apb_a']);

    expect(dbMock.dbRead.appBlock.findMany).toHaveBeenCalledTimes(1);
    const args = dbMock.dbRead.appBlock.findMany.mock.calls[0][0] as { where: unknown };
    expect(args.where).toEqual({ id: { in: ['apb_a', 'apb_b'] } });
  });

  it('runs no query for no ids', async () => {
    expect(await getAppDisplayMeta([])).toEqual([]);
    expect(dbMock.dbRead.appBlock.findMany).not.toHaveBeenCalled();
  });

  it('names, badges and iconises each app, in the order asked', async () => {
    dbMock.dbRead.appBlock.findMany.mockResolvedValue([
      {
        id: 'apb_b',
        blockId: 'bravo-block',
        status: 'pending',
        app: { name: 'Bravo Client' },
        appListing: null,
      },
      {
        id: 'apb_a',
        blockId: 'alpha-block',
        status: 'approved',
        app: { name: 'Alpha Client' },
        appListing: {
          name: 'Alpha Store',
          status: 'approved',
          icon: { url: 'icon-uuid-alpha' },
        },
      },
    ]);

    const meta = await getAppDisplayMeta(['apb_a', 'apb_b', 'apb_gone']);

    expect(meta.map((m) => [m.appBlockId, m.name, m.status])).toEqual([
      ['apb_a', 'Alpha Store', 'live'],
      ['apb_b', 'Bravo Client', 'draft'],
      // No row: still a card, named by its id as the last resort.
      ['apb_gone', 'apb_gone', 'draft'],
    ]);
    // The icon is the listing media's CDN URL, not the raw image key.
    expect(meta[0].iconUrl).toEqual(expect.stringContaining('icon-uuid-alpha'));
    expect(meta[0].iconUrl).not.toBe('icon-uuid-alpha');
    expect(meta[1].iconUrl).toBeNull();
  });
});
