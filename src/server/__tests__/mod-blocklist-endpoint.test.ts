import { beforeEach, describe, expect, it, vi } from 'vitest';
import { blocklistEditRequest, ModeratorClientError } from '@civitai/moderation';
import { BlocklistType } from '~/server/common/enums';
import {
  addBlocklistEntriesAs,
  listBlocklistAs,
  removeBlocklistEntriesAs,
  type BlocklistApiDeps,
} from '~/server/services/moderator-blocklist.service';

// `/api/mod/blocklist/*`: a moderator's API key reaching the moderator app's blocklist edit. The edit's
// own checks live there; pinned here are the page grant, who the edit is made as, and which refusals
// reach the caller.

const MOD = { id: 990000417, roles: ['moderator:lists'] };

const deps = {
  hasPageAccess: vi.fn<BlocklistApiDeps['hasPageAccess']>(),
  read: vi.fn<BlocklistApiDeps['read']>(),
  add: vi.fn<BlocklistApiDeps['add']>(),
  remove: vi.fn<BlocklistApiDeps['remove']>(),
};

beforeEach(() => {
  vi.clearAllMocks();
  deps.hasPageAccess.mockResolvedValue(true);
  deps.add.mockResolvedValue({ count: 1, cacheStale: false });
  deps.remove.mockResolvedValue({ count: 1, cacheStale: false });
});

describe('/api/mod/blocklist', () => {
  it('needs the /blocklists page grant, and sends nothing to the moderator app without it', async () => {
    deps.hasPageAccess.mockResolvedValue(false);
    const request = { type: 'ProfanityWord', entries: ['zqvx'] };

    await expect(addBlocklistEntriesAs(MOD, request, deps)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(removeBlocklistEntriesAs(MOD, request, deps)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      listBlocklistAs(MOD, { type: BlocklistType.ProfanityWord }, deps)
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(deps.hasPageAccess).toHaveBeenCalledWith(MOD);
    expect(deps.add).not.toHaveBeenCalled();
    expect(deps.remove).not.toHaveBeenCalled();
    expect(deps.read).not.toHaveBeenCalled();
  });

  // The acting moderator is the key's owner. A request naming someone else must not move the edit,
  // its mod activity row or its edit log entry onto that account.
  it('edits as the signed-in moderator, whatever userId the request carries', async () => {
    const forged = { type: 'ProfanityBenignWord', entries: ['plate'], userId: 1 };

    await expect(addBlocklistEntriesAs(MOD, forged, deps)).resolves.toEqual({
      type: 'ProfanityBenignWord',
      count: 1,
      cacheStale: false,
    });
    expect(deps.add).toHaveBeenCalledWith({
      type: 'ProfanityBenignWord',
      entries: ['plate'],
      userId: MOD.id,
    });

    await removeBlocklistEntriesAs(MOD, { ...forged, type: 'ProfanityWord' }, deps);
    expect(deps.remove).toHaveBeenCalledWith({
      type: 'ProfanityWord',
      entries: ['plate'],
      userId: MOD.id,
    });
  });

  it("passes the moderator app's own refusal through, and nothing it did not word for the caller", async () => {
    const message = 'Nothing was added — every one of those entries is already on this list.';
    deps.add.mockRejectedValueOnce(new ModeratorClientError(message, 409, undefined, true));
    await expect(
      addBlocklistEntriesAs(MOD, { type: 'ProfanityWord', entries: ['zqvx'] }, deps)
    ).rejects.toMatchObject({ code: 'CONFLICT', message });

    // An ingress refusal (the service credential refused for this action) is a fault here, never a
    // "forbidden" to the moderator: it reaches the endpoint's error handler as itself, a generic 500.
    const ingress = new ModeratorClientError('This credential cannot call this action.', 403);
    deps.remove.mockRejectedValueOnce(ingress);
    await expect(
      removeBlocklistEntriesAs(MOD, { type: 'ProfanityWord', entries: ['zqvx'] }, deps)
    ).rejects.toBe(ingress);
  });

  // Deliberate: the /blocklists page splits its add and remove forms on commas, so an entry holding a
  // comma that came in through the API could never be removed from the page. Keep the refusal unless
  // the page stops splitting on commas.
  it('refuses an entry containing a comma, which the page could never remove', () => {
    expect(
      blocklistEditRequest.safeParse({ type: 'EmailDomain', entries: ['a.com,b.com'] }).success
    ).toBe(false);
    expect(
      blocklistEditRequest.safeParse({ type: 'EmailDomain', entries: ['a.com', 'b.com'] }).success
    ).toBe(true);
  });

  it('lists entries, matching `contains` without case or boundary marks', async () => {
    deps.read.mockResolvedValue({
      id: 3,
      type: 'ProfanityWord',
      data: ['|zqvx|', 'qqzqvxr', 'other'],
    });
    const type = BlocklistType.ProfanityWord;

    await expect(listBlocklistAs(MOD, { type }, deps)).resolves.toEqual({
      type,
      id: 3,
      count: 3,
      entries: ['|zqvx|', 'qqzqvxr', 'other'],
    });
    await expect(listBlocklistAs(MOD, { type, contains: 'ZQ|VX' }, deps)).resolves.toMatchObject({
      count: 2,
      entries: ['|zqvx|', 'qqzqvxr'],
    });

    deps.read.mockResolvedValue({ type: 'UsernameExact', data: [] });
    await expect(
      listBlocklistAs(MOD, { type: BlocklistType.UsernameExact }, deps)
    ).resolves.toEqual({ type: BlocklistType.UsernameExact, id: null, count: 0, entries: [] });
  });
});
