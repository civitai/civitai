import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { readAssistantListing } from '~/server/services/app-assistant/assistant-listing.service';

/**
 * App Assistant's read of the user's own store listing (listing first, then submit; operator
 * decision 2026-12-14). Only the database is faked; the access rules are passed in.
 *
 *  - With `ensure`, an app with no listing gets the pre-approval DRAFT a first submit mints (and
 *    then reuses), and nothing is put in the review queue.
 *  - Its status is the draft's newest publish request's: a submit moves it to `in_review`.
 *  - Each piece is judged on the row's media and the manifest's text, by `computeListingProblems`.
 */

const APP = 'trending-ecosystems';
const USER = 7;

const row = (over: Record<string, unknown> = {}) => ({
  id: 'apl_draft',
  kind: 'onsite',
  status: 'draft',
  slug: APP,
  name: 'Trending Ecosystems',
  tagline: 'Rising this week',
  description: 'Ecosystems trending on Civitai',
  category: 'tools',
  contentRating: 'g',
  appBlockId: null,
  userId: USER,
  iconId: 11,
  coverId: 12,
  icon: { url: 'icon-key' },
  cover: { url: 'cover-key' },
  _count: { screenshots: 2 },
  ...over,
});

const MANIFEST = {
  name: 'Trending Ecosystems',
  tagline: 'Rising this week',
  description: 'Ecosystems trending on Civitai',
  category: 'tools',
};

function access({ owns = true, mayEdit = true } = {}) {
  return {
    ownsApp: vi.fn(async () => owns),
    mayEdit: vi.fn(async () => mayEdit),
  };
}

const listingFind = () => dbMock.dbWrite.appListing.findFirst;
const create = () => dbMock.dbWrite.appListing.create;
const latestRequest = () => dbMock.dbWrite.appBlockPublishRequest.findFirst;

beforeEach(() => {
  listingFind().mockReset();
  create().mockReset();
  create().mockResolvedValue({});
  latestRequest().mockReset();
  latestRequest().mockResolvedValue(null);
  dbMock.dbWrite.appBlock.findFirst.mockReset();
  dbMock.dbWrite.appBlock.findFirst.mockResolvedValue(null);
  dbMock.dbWrite.appListing.updateMany.mockReset();
  dbMock.dbWrite.appListing.updateMany.mockResolvedValue({ count: 1 });
  dbMock.dbWrite.appBlockPublishRequest.create.mockReset();
});

describe('the draft listing is made before submit, outside the review queue', () => {
  it('ensure on an app with no listing mints the on-site pre-approval draft', async () => {
    listingFind().mockResolvedValueOnce(null).mockResolvedValueOnce(row());
    const rules = access();
    const listing = await readAssistantListing({
      userId: USER,
      app: APP,
      ensure: true,
      manifest: MANIFEST,
      access: rules,
    });
    expect(create()).toHaveBeenCalledTimes(1);
    // The exact shape `submitVersion`'s first submit reuses (kind, status, no AppBlock, owner)
    // and its approve adopts (`draftTransitionWhere`).
    expect(create().mock.calls[0]![0].data).toMatchObject({
      kind: 'onsite',
      status: 'draft',
      slug: APP,
      appBlockId: null,
      userId: USER,
      name: 'Trending Ecosystems',
      description: 'Ecosystems trending on Civitai',
      tagline: 'Rising this week',
      category: 'tools',
    });
    // Nothing goes to the moderators: the review queue is a pending publish request.
    expect(dbMock.dbWrite.appBlockPublishRequest.create).not.toHaveBeenCalled();
    expect(listing).toMatchObject({ app: APP, listingId: 'apl_draft', status: 'draft' });
  });

  it('makes nothing for an app that is not one of the user’s own', async () => {
    listingFind().mockResolvedValue(null);
    const listing = await readAssistantListing({
      userId: USER,
      app: APP,
      ensure: true,
      manifest: MANIFEST,
      access: access({ owns: false }),
    });
    expect(listing).toBeNull();
    expect(create()).not.toHaveBeenCalled();
  });

  it('makes nothing for an app that already exists (its approve makes its listing)', async () => {
    listingFind().mockResolvedValue(null);
    dbMock.dbWrite.appBlock.findFirst.mockResolvedValue({ id: 'ab_1' });
    const rules = access();
    expect(
      await readAssistantListing({
        userId: USER,
        app: APP,
        ensure: true,
        manifest: null,
        access: rules,
      })
    ).toBeNull();
    expect(create()).not.toHaveBeenCalled();
    expect(rules.ownsApp).not.toHaveBeenCalled();
  });

  it('only reads, without ensure (a card read again on load makes no draft)', async () => {
    listingFind().mockResolvedValue(null);
    expect(
      await readAssistantListing({
        userId: USER,
        app: APP,
        ensure: false,
        manifest: MANIFEST,
        access: access(),
      })
    ).toBeNull();
    expect(create()).not.toHaveBeenCalled();
  });

  it('someone else’s listing on the key reads as none', async () => {
    listingFind().mockResolvedValue(row({ userId: 99 }));
    expect(
      await readAssistantListing({
        userId: USER,
        app: APP,
        ensure: true,
        manifest: MANIFEST,
        access: access({ mayEdit: false }),
      })
    ).toBeNull();
    expect(create()).not.toHaveBeenCalled();
  });
});

describe('the listing status, for the card', () => {
  it.each([
    ['a draft never sent', row(), null, 'draft'],
    ['a draft whose first version waits for review', row(), 'pending', 'in_review'],
    ['a draft whose first version was rejected', row(), 'rejected', 'rejected'],
    ['an approved listing', row({ status: 'approved', appBlockId: 'ab_1' }), null, 'approved'],
    [
      'a listing re-queued for review',
      row({ status: 'pending', appBlockId: 'ab_1' }),
      null,
      'in_review',
    ],
  ] as const)('%s', async (_, listingRow, requestStatus, status) => {
    listingFind().mockResolvedValue(listingRow);
    latestRequest().mockResolvedValue(requestStatus ? { status: requestStatus } : null);
    const listing = await readAssistantListing({
      userId: USER,
      app: APP,
      ensure: false,
      manifest: null,
      access: access(),
    });
    expect(listing?.status).toBe(status);
  });

  it('a submit moves the draft to review', async () => {
    listingFind().mockResolvedValue(row());
    const read = () =>
      readAssistantListing({
        userId: USER,
        app: APP,
        ensure: true,
        manifest: null,
        access: access(),
      });
    expect((await read())?.status).toBe('draft');
    // The user's press made the pending publish request.
    latestRequest().mockResolvedValue({ status: 'pending' });
    expect((await read())?.status).toBe('in_review');
    expect(create()).not.toHaveBeenCalled();
  });
});

describe('a first submission or an update (#12500 Q2)', () => {
  it('a draft with no app yet is a first submission; a listing linked to a live app is not', async () => {
    const read = () =>
      readAssistantListing({
        userId: USER,
        app: APP,
        ensure: false,
        manifest: null,
        access: access(),
      });
    listingFind().mockResolvedValue(row());
    expect((await read())?.approvedBefore).toBe(false);
    listingFind().mockResolvedValue(row({ status: 'approved', appBlockId: 'ab_live' }));
    expect((await read())?.approvedBefore).toBe(true);
    // An update waiting for review is still an app with an approved version.
    listingFind().mockResolvedValue(row({ status: 'pending', appBlockId: 'ab_live' }));
    expect((await read())?.approvedBefore).toBe(true);
  });
});

describe('each piece, as the next submission would publish it', () => {
  const codes = async (
    listingRow: Record<string, unknown>,
    manifest: Record<string, string> | null
  ) => {
    listingFind().mockResolvedValue(listingRow);
    const listing = await readAssistantListing({
      userId: USER,
      app: APP,
      ensure: false,
      manifest,
      access: access(),
    });
    return listing?.problems.map((p) => p.code);
  };

  it('media come from the listing row', async () => {
    expect(await codes(row({ coverId: null, cover: null }), MANIFEST)).toEqual(['missing-cover']);
    expect(await codes(row({ iconId: null, icon: null }), MANIFEST)).toEqual(['missing-icon']);
    expect(await codes(row({ _count: { screenshots: 0 } }), MANIFEST)).toEqual(['no-screenshots']);
  });

  it('text comes from the manifest the submission carries, not the row', async () => {
    // The row has a description; the manifest (what will be published) has none.
    expect(await codes(row(), { ...MANIFEST, description: '  ' })).toEqual(['empty-description']);
    expect(await codes(row({ description: null }), MANIFEST)).toEqual([]);
    expect(await codes(row(), { ...MANIFEST, tagline: '' })).toEqual(['empty-tagline']);
  });

  it('an approved listing is judged on the next version’s manifest, and left as it is', async () => {
    // An update: the approve writes the new version's text, so that is what is judged; the live
    // listing's own copy is never written from here.
    const live = row({ status: 'approved', appBlockId: 'ab_1' });
    expect(await codes(live, { ...MANIFEST, description: '' })).toEqual(['empty-description']);
    expect(await codes({ ...live, description: null }, MANIFEST)).toEqual([]);
    expect(dbMock.dbWrite.appListing.updateMany).not.toHaveBeenCalled();
  });

  it('a read never writes the listing, even when the manifest’s text differs (#12500 D2)', async () => {
    listingFind().mockResolvedValue(row({ description: 'old words', name: 'Old name' }));
    const listing = await readAssistantListing({
      userId: USER,
      app: APP,
      ensure: true,
      manifest: MANIFEST,
      access: access(),
    });
    expect(dbMock.dbWrite.appListing.updateMany).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.appListing.update).not.toHaveBeenCalled();
    expect(create()).not.toHaveBeenCalled();
    // Judged and shown as the submission would publish it.
    expect(listing).toMatchObject({ name: 'Trending Ecosystems', problems: [] });
  });
});
