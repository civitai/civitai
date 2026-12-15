import { beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { getAppDisplayMeta } from '~/server/services/blocks/app-display-meta.service';
import type { AppDisplayMeta } from '~/shared/utils/app-display';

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
    await getAppDisplayMeta(['apb_a', 'apb_b', 'apb_a'], {
      currentAppIds: new Set(['apb_a', 'apb_b']),
    });

    expect(dbMock.dbRead.appBlock.findMany).toHaveBeenCalledTimes(1);
    const args = dbMock.dbRead.appBlock.findMany.mock.calls[0][0] as { where: unknown };
    expect(args.where).toEqual({ id: { in: ['apb_a', 'apb_b'] } });
  });

  it('runs no query for no ids', async () => {
    expect(await getAppDisplayMeta([], { currentAppIds: new Set() })).toEqual([]);
    expect(dbMock.dbRead.appBlock.findMany).not.toHaveBeenCalled();
  });

  it('🔴 a TRANSFERRED app gets nothing from the current listing — not even a query', async () => {
    // The caller still has earnings rows for `apb_gone` (snapshotted owner), but the app now
    // belongs to someone else. Its CURRENT listing — here a draft with a distinctive name —
    // is the new owner's, and must not reach the old owner's dashboard in any form.
    dbMock.dbRead.appBlock.findMany.mockImplementation((async (args: {
      where: { id: { in: string[] } };
    }) =>
      [
        {
          id: 'apb_mine',
          blockId: 'mine-block',
          status: 'approved',
          app: { name: 'Mine Client' },
          appListing: { name: 'Mine Store', status: 'approved', icon: null },
        },
        {
          id: 'apb_gone',
          blockId: 'gone-block',
          status: 'pending',
          app: { name: 'New Owner Client' },
          appListing: {
            name: 'Secret Draft Listing',
            status: 'draft',
            icon: { url: 'new-owner-icon-uuid' },
          },
        },
      ].filter((r) => args.where.id.in.includes(r.id))) as never);

    const meta = await getAppDisplayMeta(['apb_mine', 'apb_gone'], {
      currentAppIds: new Set(['apb_mine']),
    });

    expect(meta).toEqual([
      { appBlockId: 'apb_mine', name: 'Mine Store', iconUrl: null, status: 'live' },
      { appBlockId: 'apb_gone', transferred: true },
    ]);
    const flat = JSON.stringify(meta);
    for (const leak of [
      'Secret Draft Listing',
      'New Owner Client',
      'gone-block',
      'new-owner-icon-uuid',
    ])
      expect(flat, leak).not.toContain(leak);
    // Not looked up at all: the only ids queried are the caller's current apps.
    const args = dbMock.dbRead.appBlock.findMany.mock.calls[0][0] as { where: unknown };
    expect(args.where).toEqual({ id: { in: ['apb_mine'] } });
  });

  it('every id transferred: no query at all', async () => {
    const meta = await getAppDisplayMeta(['apb_gone'], { currentAppIds: new Set() });
    expect(meta).toEqual([{ appBlockId: 'apb_gone', transferred: true }]);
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

    const meta = await getAppDisplayMeta(['apb_a', 'apb_b', 'apb_gone'], {
      // `apb_gone` is still the caller's (seated) but its row is missing.
      currentAppIds: new Set(['apb_a', 'apb_b', 'apb_gone']),
    });

    // Every id here is the caller's, so none is `transferred`; narrow to the named shape.
    expect(meta.some((m) => m.transferred)).toBe(false);
    const named = meta.filter(
      (m): m is Exclude<AppDisplayMeta, { transferred: true }> => !m.transferred
    );
    expect(named.map((m) => [m.appBlockId, m.name, m.status])).toEqual([
      ['apb_a', 'Alpha Store', 'live'],
      ['apb_b', 'Bravo Client', 'draft'],
      // No row: still a card, named by its id as the last resort.
      ['apb_gone', 'apb_gone', 'draft'],
    ]);
    // The icon is the listing media's CDN URL, not the raw image key.
    expect(named[0].iconUrl).toEqual(expect.stringContaining('icon-uuid-alpha'));
    expect(named[0].iconUrl).not.toBe('icon-uuid-alpha');
    expect(named[1].iconUrl).toBeNull();
  });
});
