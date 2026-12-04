import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { PermissionSet } from '../../../lib/permissions';

const { upsertBlocklist, removeBlocklistItems, getBlocklistDTO, unknownTagNames, logToAxiom } =
  vi.hoisted(() => ({
    upsertBlocklist: vi.fn(),
    removeBlocklistItems: vi.fn(),
    getBlocklistDTO: vi.fn(),
    unknownTagNames: vi.fn(),
    logToAxiom: vi.fn(),
  }));
const { BlocklistNotSeededError, BlocklistProtectedEntryError } = vi.hoisted(() => ({
  BlocklistNotSeededError: class extends Error {},
  BlocklistProtectedEntryError: class extends Error {
    constructor(readonly entries: string[] | null) {
      super(`protected: ${entries?.join(', ')}`);
    }
  },
}));
vi.mock('../../../lib/server/blocklist.service', () => ({
  BlocklistRowMismatchError: class extends Error {},
  BlocklistNotSeededError,
  BlocklistProtectedEntryError,
  BlocklistBelowFloorError: class extends Error {},
  SCAN_MINOR_REVIEW_LOCKED_TYPE: 'ScanMinorReviewTagLocked',
  getBlocklistDTO,
  upsertBlocklist,
  removeBlocklistItems,
  unknownTagNames,
}));
vi.mock('../../../lib/server/axiom', () => ({ logToAxiom }));

vi.mock('../../../lib/server/user-actions.service', () => ({ callModEndpoint: vi.fn() }));
// The load's query parser reaches the database client, which throws at import without an env.
const { parseQuery } = vi.hoisted(() => ({ parseQuery: vi.fn() }));
vi.mock('../../../lib/server/query', () => ({ parseQuery }));

const { actions, load } = await import('../+page.server');

const SCAN_GRANT: PermissionSet = { 'blocklists.scanMinorReview': true };

const post = (
  action: 'add' | 'remove',
  fields: Record<string, string>,
  grants: PermissionSet = SCAN_GRANT
) => {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) body.set(key, value);
  const request = new Request(`http://localhost/blocklists?/${action}`, { method: 'POST', body });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return actions[action]({ request, locals: { user: { id: 1 }, grants } } as any);
};

const add = (type: string, blocklist: string, confirmImpact?: string, grants?: PermissionSet) =>
  post(
    'add',
    { type, blocklist, ...(confirmImpact === undefined ? {} : { confirmImpact }) },
    grants
  );

describe('blocklists add action', () => {
  beforeEach(() => {
    upsertBlocklist.mockReset();
    upsertBlocklist.mockResolvedValue({ count: 1, cacheStale: false });
    // No moderator allow row: the shipped allow list, which holds none of these synthetic words.
    getBlocklistDTO.mockReset();
    getBlocklistDTO.mockResolvedValue({ type: 'ProfanityBenignWord', data: [] });
  });

  describe('a Profanity Word entry that matches allowed words', () => {
    beforeEach(() => {
      getBlocklistDTO.mockResolvedValue({
        id: 3,
        type: 'ProfanityBenignWord',
        data: ['zorbspreadsheet', 'unrelated'],
      });
    });

    it('is not saved until the same text is submitted again', async () => {
      const result = await add('ProfanityWord', 'zorbspread');
      expect(result).toMatchObject({
        status: 409,
        data: {
          error: expect.stringContaining('"zorbspread" matches 1 allowed word (zorbspreadsheet)'),
          confirmImpact: 'zorbspread',
        },
      });
      expect(upsertBlocklist).not.toHaveBeenCalled();

      await add('ProfanityWord', 'zorbspread', 'zorbspread');
      expect(upsertBlocklist).toHaveBeenCalledOnce();
    });

    it('asks again when the text changed since the warning', async () => {
      const result = await add('ProfanityWord', 'zorbspread, zorbextra', 'zorbspread');
      expect(result).toMatchObject({ status: 409 });
      expect(upsertBlocklist).not.toHaveBeenCalled();
    });

    it('does not ask for an entry anchored where no allowed word matches', async () => {
      await add('ProfanityWord', 'zorbspread|');
      expect(upsertBlocklist).toHaveBeenCalledOnce();
    });
  });

  it('answers 409, not 500, when the Profanity Word list has not been seeded', async () => {
    upsertBlocklist.mockRejectedValue(new BlocklistNotSeededError());
    const result = await add('ProfanityWord', 'zorblat');
    expect(result).toMatchObject({
      status: 409,
      data: { error: expect.stringContaining('not been set up') },
    });
  });

  it('refuses a multi-word Profanity Benign Word entry and saves nothing', async () => {
    const result = await add('ProfanityBenignWord', 'spreadsheet, fu manchu');
    expect(result).toMatchObject({
      status: 400,
      data: { error: expect.stringContaining('"fu manchu"') },
    });
    expect(upsertBlocklist).not.toHaveBeenCalled();
  });

  it('saves a single-word entry', async () => {
    await add('ProfanityBenignWord', 'spreadsheet');
    expect(upsertBlocklist).toHaveBeenCalledOnce();
  });

  it('saves a multi-word entry on a phrase list', async () => {
    await add('PromptBenignPhrase', 'teen titans');
    expect(upsertBlocklist).toHaveBeenCalledOnce();
  });

  it('refuses a POI search rule that matching would strip to nothing', async () => {
    const result = await add('SemanticSearchPoiRefuse', 'zqvoxpoitoken, 日本語');
    expect(result).toMatchObject({
      status: 400,
      data: { error: expect.stringContaining('"日本語"') },
    });
    expect(upsertBlocklist).not.toHaveBeenCalled();
  });

  describe('a Scan Minor Review Tag entry', () => {
    const KNOWN = 'zorb tag';
    beforeEach(() => {
      unknownTagNames.mockReset();
      unknownTagNames.mockImplementation(async (names: string[]) =>
        names.filter((name) => name !== KNOWN)
      );
    });

    it('is refused when no image tag has that name, and nothing is saved', async () => {
      const result = await add('ScanMinorReviewTag', `${KNOWN}, zorb typo`);
      expect(result).toMatchObject({
        status: 400,
        data: { error: expect.stringContaining('"zorb typo"') },
      });
      expect(upsertBlocklist).not.toHaveBeenCalled();
    });

    it('is saved in the stored tag spelling', async () => {
      await add('ScanMinorReviewTag', 'Zorb_Tag');
      expect(unknownTagNames).toHaveBeenCalledWith([KNOWN]);
      expect(upsertBlocklist).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'ScanMinorReviewTag', blocklist: [KNOWN] })
      );
    });
  });

  it('saves a punctuated POI search rule', async () => {
    await add('SemanticSearchPoiRefuse', "zq-vox o'poi");
    expect(upsertBlocklist).toHaveBeenCalledOnce();
  });

  describe('Scan Minor Review Tag edits', () => {
    beforeEach(() => {
      unknownTagNames.mockReset();
      unknownTagNames.mockResolvedValue([]);
      removeBlocklistItems.mockReset();
      removeBlocklistItems.mockResolvedValue({ count: 1, cacheStale: false });
      logToAxiom.mockReset();
    });

    it('refuses an add without the grant, writes nothing and logs the refusal', async () => {
      const result = await add('ScanMinorReviewTag', 'zorb tag', undefined, {});
      expect(result).toMatchObject({ status: 403 });
      expect(upsertBlocklist).not.toHaveBeenCalled();
      expect(logToAxiom).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'scan-minor-review-list-change',
          payload: expect.objectContaining({
            userId: 1,
            activity: 'add',
            refused: 'permission',
            entries: ['zorb tag'],
          }),
        })
      );
    });

    it('refuses a removal without the grant, writes nothing and logs the refusal', async () => {
      const result = await post(
        'remove',
        { type: 'ScanMinorReviewTag', id: '7', blocklist: 'zorb tag' },
        {}
      );
      expect(result).toMatchObject({ status: 403 });
      expect(removeBlocklistItems).not.toHaveBeenCalled();
      expect(logToAxiom).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'scan-minor-review-list-change',
          payload: expect.objectContaining({
            userId: 1,
            rowId: 7,
            activity: 'remove',
            refused: 'permission',
          }),
        })
      );
    });

    it('adds and removes with the grant', async () => {
      expect(await add('ScanMinorReviewTag', 'zorb tag')).toMatchObject({ success: true });
      expect(upsertBlocklist).toHaveBeenCalledOnce();
      expect(
        await post('remove', { type: 'ScanMinorReviewTag', id: '7', blocklist: 'zorb tag' })
      ).toMatchObject({ success: true });
      expect(removeBlocklistItems).toHaveBeenCalledOnce();
    });

    it('does not ask other lists for the grant', async () => {
      expect(await add('EmailDomain', 'zorb.example', undefined, {})).toMatchObject({
        success: true,
      });
      expect(
        await post('remove', { type: 'EmailDomain', id: '7', blocklist: 'zorb.example' }, {})
      ).toMatchObject({ success: true });
    });

    it('answers 409 when a removal names a protected entry', async () => {
      removeBlocklistItems.mockRejectedValue(new BlocklistProtectedEntryError(['zorb tag']));
      const result = await post('remove', {
        type: 'ScanMinorReviewTag',
        id: '7',
        blocklist: 'zorb tag',
      });
      expect(result).toMatchObject({
        status: 409,
        data: { error: expect.stringContaining('zorb tag') },
      });
    });
  });
});

describe('blocklists page load', () => {
  const view = (type: string, grants: PermissionSet) => {
    parseQuery.mockReturnValue({ type });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return load({ url: new URL('http://localhost/blocklists'), locals: { grants } } as any);
  };

  beforeEach(() => {
    getBlocklistDTO.mockReset();
    getBlocklistDTO.mockImplementation(async ({ type }: { type: string }) =>
      type === 'ScanMinorReviewTagLocked'
        ? { id: 9, type, data: ['Zorb_Kept'] }
        : { id: 7, type, data: ['zorb kept', 'zorb loose'] }
    );
  });

  it('shows the scan minor review list read-only without the grant', async () => {
    expect(await view('ScanMinorReviewTag', {})).toMatchObject({ canEdit: false });
    expect(await view('ScanMinorReviewTag', SCAN_GRANT)).toMatchObject({ canEdit: true });
  });

  it('names its protected entries in normalized spelling', async () => {
    expect(await view('ScanMinorReviewTag', SCAN_GRANT)).toMatchObject({
      protectedEntries: ['zorb kept'],
    });
  });

  it('leaves other lists editable with nothing protected', async () => {
    expect(await view('EmailDomain', {})).toMatchObject({ canEdit: true, protectedEntries: [] });
    expect(getBlocklistDTO).not.toHaveBeenCalledWith({ type: 'ScanMinorReviewTagLocked' });
  });
});
