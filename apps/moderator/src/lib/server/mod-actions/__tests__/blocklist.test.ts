import { beforeEach, describe, expect, it, vi } from 'vitest';

// The blocklist mod actions behind the main app's `/api/mod/blocklist/*`. The checks on the entries
// themselves are the page's (`blocklist-edit.ts`, driven by the page's own action tests); what is
// pinned here is who the edit is made as, and what that moderator may do.

const { addBlocklistEntries, removeBlocklistEntries, moderatorById } = vi.hoisted(() => ({
  addBlocklistEntries: vi.fn(),
  removeBlocklistEntries: vi.fn(),
  moderatorById: vi.fn(),
}));
vi.mock('$lib/server/db', () => ({ dbRead: {}, dbWrite: {} }));
vi.mock('$lib/server/blocklist-edit', () => ({ addBlocklistEntries, removeBlocklistEntries }));
vi.mock('$lib/server/mod-actions/moderator', () => ({ moderatorById }));

const { applyGrants } = await import('$lib/server/access');
const { permissionKey } = await import('$lib/permissions');
const { blocklistAdd, blocklistRemove } = await import('$lib/server/mod-actions/blocklist');

const MOD = { id: 41, roles: ['moderator:lists'] };
const PAGE = { '/blocklists': ['moderator:lists'] };
const SCAN = { [permissionKey('blocklists.scanMinorReview')]: ['moderator:lists'] };

beforeEach(() => {
  vi.clearAllMocks();
  moderatorById.mockResolvedValue(MOD);
  addBlocklistEntries.mockResolvedValue({ ok: true, count: 2, cacheStale: false });
  removeBlocklistEntries.mockResolvedValue({ ok: true, count: 1, cacheStale: true });
});

const add = (input: Record<string, unknown>) =>
  blocklistAdd.handler(blocklistAdd.schema.parse({ userId: MOD.id, ...input }));
const remove = (input: Record<string, unknown>) =>
  blocklistRemove.handler(blocklistRemove.schema.parse({ userId: MOD.id, ...input }));

describe('blocklist mod actions', () => {
  it('refuse a moderator without the /blocklists page, and write nothing', async () => {
    applyGrants({});
    await expect(add({ type: 'ProfanityBenignWord', entries: ['plate'] })).rejects.toMatchObject({
      status: 403,
      public: true,
    });
    await expect(remove({ type: 'ProfanityWord', entries: ['plate'] })).rejects.toMatchObject({
      status: 403,
    });
    expect(addBlocklistEntries).not.toHaveBeenCalled();
    expect(removeBlocklistEntries).not.toHaveBeenCalled();
  });

  it('edit as the asserted moderator, with the scan list grant they hold and no other', async () => {
    applyGrants(PAGE);
    await add({ type: 'ProfanityBenignWord', entries: ['plate', 'tray'] });
    expect(moderatorById).toHaveBeenCalledWith(MOD.id);
    expect(addBlocklistEntries).toHaveBeenCalledWith({
      type: 'ProfanityBenignWord',
      id: undefined,
      items: ['plate', 'tray'],
      userId: MOD.id,
      canEditScanList: false,
      impactConfirmed: false,
    });

    applyGrants({ ...PAGE, ...SCAN });
    await remove({ type: 'ScanMinorReviewTag', id: 9, entries: ['tag'] });
    expect(removeBlocklistEntries).toHaveBeenCalledWith({
      type: 'ScanMinorReviewTag',
      id: 9,
      items: ['tag'],
      userId: MOD.id,
      canEditScanList: true,
    });
  });

  it('confirm the profanity impact warning only on an explicit true', async () => {
    applyGrants(PAGE);
    await add({ type: 'ProfanityWord', entries: ['zqvx'], confirmImpact: true });
    expect(addBlocklistEntries.mock.calls[0][0].impactConfirmed).toBe(true);
  });

  it("answer the row's change, and keep a refusal's status and message for the caller", async () => {
    applyGrants(PAGE);
    await expect(add({ type: 'ProfanityBenignWord', entries: ['plate'] })).resolves.toEqual({
      count: 2,
      cacheStale: false,
    });

    removeBlocklistEntries.mockResolvedValueOnce({
      ok: false,
      status: 409,
      error: 'Nothing was removed — those entries are no longer on this list. Reload the page.',
    });
    await expect(remove({ type: 'ProfanityWord', entries: ['gone'] })).rejects.toMatchObject({
      status: 409,
      public: true,
      message: 'Nothing was removed — those entries are no longer on this list. Reload the page.',
    });
  });
});
