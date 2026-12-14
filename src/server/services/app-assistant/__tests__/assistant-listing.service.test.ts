import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { listingOfAnswer } from '@civitai/app-assistant';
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
    mayShipApp: vi.fn(async () => false),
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
    // The app's read, the slug claim's read, then the read of the draft just made.
    listingFind()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(row());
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

  it('makes nothing for another user’s live app under the key: the name is taken', async () => {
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
    ).toEqual({ refused: 'name_taken' });
    expect(create()).not.toHaveBeenCalled();
    // Not one of the user's apps: nothing is said about the name at all.
    expect(
      await readAssistantListing({
        userId: USER,
        app: APP,
        ensure: true,
        manifest: null,
        access: access({ owns: false }),
      })
    ).toBeNull();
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

  it('someone else’s live listing on the key: the name is taken, and nothing is made', async () => {
    listingFind().mockResolvedValue({ ...row({ userId: 99 }), updatedAt: new Date() });
    expect(
      await readAssistantListing({
        userId: USER,
        app: APP,
        ensure: true,
        manifest: MANIFEST,
        access: access({ mayEdit: false }),
      })
    ).toEqual({ refused: 'name_taken' });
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
    expect(listingOfAnswer(listing)?.status).toBe(status);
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
    expect(listingOfAnswer(await read())?.status).toBe('draft');
    // The user's press made the pending publish request.
    latestRequest().mockResolvedValue({ status: 'pending' });
    expect(listingOfAnswer(await read())?.status).toBe('in_review');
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
    expect(listingOfAnswer(await read())?.approvedBefore).toBe(false);
    listingFind().mockResolvedValue(row({ status: 'approved', appBlockId: 'ab_live' }));
    expect(listingOfAnswer(await read())?.approvedBefore).toBe(true);
    // An update waiting for review is still an app with an approved version.
    listingFind().mockResolvedValue(row({ status: 'pending', appBlockId: 'ab_live' }));
    expect(listingOfAnswer(await read())?.approvedBefore).toBe(true);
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
    return listingOfAnswer(listing)?.problems.map((p) => p.code);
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

/**
 * A store slug is global, App Assistant keys are per user (#12500 R1): two users can both have
 * `todo-list`. A draft made early must neither block the other user for good nor be a free way to
 * squat names. Driven over a small in-memory stand-in for the two tables these rules read.
 */
describe('a draft listing holds its name only while it is live (#12500 R1)', () => {
  const A = 101;
  const B = 202;
  const DAY = 24 * 60 * 60 * 1000;
  type Listing = ReturnType<typeof row> & { updatedAt: Date; revisionOfId: null };
  type Request = {
    slug: string;
    submittedByUserId: number;
    status: string;
    submittedAt?: Date;
    reviewedAt?: Date | null;
  };
  let listings: Listing[];
  let requests: Request[];
  /** Requests default to a submit and decision long ago: only a test that says so is recent. */
  const LONG_AGO = new Date(Date.now() - 300 * 24 * 60 * 60 * 1000);
  const at = (r: Request) => ({ submittedAt: LONG_AGO, reviewedAt: null, ...r });

  const draftOf = (userId: number, daysOld: number, over: Record<string, unknown> = {}) =>
    ({
      ...row({ id: `apl_${userId}_${daysOld}`, userId }),
      updatedAt: new Date(Date.now() - daysOld * DAY),
      revisionOfId: null,
      ...over,
    } as Listing);

  const matchOne = (r: Request, where: Record<string, unknown>): boolean => {
    const q = at(r);
    if (Array.isArray(where.OR) && !where.OR.some((w) => matchOne(r, w))) return false;
    const gte = (v: unknown, d: Date | null) =>
      v === undefined || (d !== null && d >= (v as { gte: Date }).gte);
    return (
      (where.slug === undefined ||
        (typeof where.slug === 'object'
          ? (where.slug as { in: string[] }).in.includes(q.slug)
          : q.slug === where.slug)) &&
      (where.status === undefined ||
        (typeof where.status === 'object'
          ? (where.status as { in: string[] }).in.includes(q.status)
          : q.status === where.status)) &&
      (where.submittedByUserId === undefined ||
        (typeof where.submittedByUserId === 'object'
          ? q.submittedByUserId !== (where.submittedByUserId as { not: number }).not
          : q.submittedByUserId === where.submittedByUserId)) &&
      gte(where.submittedAt, q.submittedAt) &&
      gte(where.reviewedAt, q.reviewedAt)
    );
  };
  const matches = matchOne;

  beforeEach(() => {
    listings = [];
    requests = [];
    listingFind().mockImplementation(
      (async ({ where }: { where: { slug: string } }) =>
        listings.find((l) => l.slug === where.slug) ?? null) as never
    );
    dbMock.dbWrite.appListing.findMany.mockReset();
    dbMock.dbWrite.appListing.findMany.mockImplementation((async ({
      where,
    }: {
      where: { userId: number };
    }) =>
      listings.filter(
        (l) => l.userId === where.userId && l.status === 'draft' && l.appBlockId === null
      )) as never);
    create().mockImplementation((async ({ data }: { data: Record<string, unknown> }) => {
      listings.push({ ...row(data), updatedAt: new Date(), revisionOfId: null } as Listing);
      return data;
    }) as never);
    // `deleteExpiredDraft`'s statement, as the SQL says: [id, userId, cutoff, ...statuses, cutoff, cutoff].
    dbMock.dbWrite.$executeRaw.mockReset();
    dbMock.dbWrite.$executeRaw.mockImplementation((async (sql: { values: unknown[] }) => {
      const [id, userId, cutoff] = sql.values as [string, number, Date];
      const before = listings.length;
      listings = listings.filter(
        (l) =>
          !(
            l.id === id &&
            l.userId === userId &&
            l.status === 'draft' &&
            l.appBlockId === null &&
            l.updatedAt < cutoff &&
            !requests.some((r) => {
              const q = at(r);
              return (
                q.slug === l.slug &&
                q.submittedByUserId === l.userId &&
                (['pending', 'approved'].includes(q.status) ||
                  q.submittedAt >= cutoff ||
                  (q.reviewedAt !== null && q.reviewedAt >= cutoff))
              );
            })
          )
      );
      return before - listings.length;
    }) as never);
    latestRequest().mockImplementation(
      (async ({ where }: { where: Record<string, unknown> }) =>
        requests.find((r) => matches(r, where)) ?? null) as never
    );
    dbMock.dbWrite.appBlockPublishRequest.findMany.mockReset();
    dbMock.dbWrite.appBlockPublishRequest.findMany.mockImplementation((async ({
      where,
    }: {
      where: Record<string, unknown>;
    }) => requests.filter((r) => matches(r, where)).map(at)) as never);
  });

  /** `userId`'s App Assistant reading its `APP` listing, making the draft if it has none. */
  const ensure = (userId: number) =>
    readAssistantListing({
      userId,
      app: APP,
      ensure: true,
      manifest: MANIFEST,
      access: {
        ...access(),
        mayEdit: vi.fn(async (id: string) => listings.find((l) => l.id === id)?.userId === userId),
      },
    });

  it('B is told to rename while A’s draft is live, and gets the name once it has expired', async () => {
    listings.push(draftOf(A, 13));
    expect(await ensure(B)).toEqual({ refused: 'name_taken' });
    expect(listings.map((l) => l.userId)).toEqual([A]);

    listings = [draftOf(A, 15)];
    const mine = await ensure(B);
    expect(mine).toMatchObject({ status: 'draft', approvedBefore: false });
    expect(listings.map((l) => l.userId)).toEqual([B]);
  });

  it('a draft whose owner has a pending or approved request is never superseded', async () => {
    for (const status of ['pending', 'approved']) {
      listings = [draftOf(A, 400)];
      requests = [{ slug: APP, submittedByUserId: A, status }];
      expect(await ensure(B)).toEqual({ refused: 'name_taken' });
      expect(listings.map((l) => l.userId)).toEqual([A]);
    }
  });

  it('a withdrawn or rejected draft is request-less: it expires like a draft never sent', async () => {
    listings = [draftOf(A, 30)];
    requests = [{ slug: APP, submittedByUserId: A, status: 'withdrawn' }];
    expect(await ensure(B)).toMatchObject({ status: 'draft' });
    expect(listings.map((l) => l.userId)).toEqual([B]);
  });

  it('the caller’s own draft is never superseded, however old', async () => {
    listings = [draftOf(B, 400)];
    expect(await ensure(B)).toMatchObject({ listingId: 'apl_202_400' });
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
  });

  it('another user’s pending first submission holds the name before any draft exists (Y2)', async () => {
    requests = [{ slug: APP, submittedByUserId: A, status: 'pending' }];
    expect(await ensure(B)).toEqual({ refused: 'name_taken' });
    expect(create()).not.toHaveBeenCalled();
  });

  it('a listing’s status is its OWNER’s request, never another user’s (Y2)', async () => {
    listings = [draftOf(B, 1, { slug: APP })];
    requests = [{ slug: APP, submittedByUserId: A, status: 'pending' }];
    expect(await ensure(B)).toMatchObject({ status: 'draft' });
  });

  it('a draft rejected or withdrawn recently is live, however old its updatedAt (#12500 Y1)', async () => {
    // Submitted on day 3, untouched since, decided yesterday after weeks in review.
    listings = [draftOf(A, 30)];
    const yesterday = new Date(Date.now() - DAY);
    requests = [{ slug: APP, submittedByUserId: A, status: 'rejected', reviewedAt: yesterday }];
    expect(await ensure(B)).toEqual({ refused: 'name_taken' });
    expect(listings.map((l) => l.userId)).toEqual([A]);
    // Submitted recently and withdrawn (a withdraw records no time; its submit does).
    requests = [{ slug: APP, submittedByUserId: A, status: 'withdrawn', submittedAt: yesterday }];
    expect(await ensure(B)).toEqual({ refused: 'name_taken' });
    expect(listings.map((l) => l.userId)).toEqual([A]);
    // And once that activity is past the expiry too, it may be superseded.
    requests = [{ slug: APP, submittedByUserId: A, status: 'rejected', reviewedAt: LONG_AGO }];
    expect(await ensure(B)).toMatchObject({ status: 'draft' });
    expect(listings.map((l) => l.userId)).toEqual([B]);
  });

  it('a capped caller deletes nobody’s expired draft (#12500 Y2)', async () => {
    listings = [
      draftOf(A, 40),
      ...Array.from({ length: 5 }, (_, i) =>
        draftOf(B, 1, { id: `apl_b_${i}`, slug: `b-app-${i}` })
      ),
    ];
    expect(await ensure(B)).toEqual({ refused: 'draft_limit' });
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
    expect(listings.filter((l) => l.slug === APP).map((l) => l.userId)).toEqual([A]);
  });

  it('a reserved name, and the user’s own other listing, are not "another developer’s" (🟢)', async () => {
    const reserved = await readAssistantListing({
      userId: B,
      app: 'app-reserved--name',
      ensure: true,
      manifest: MANIFEST,
      access: access(),
    });
    expect(reserved).toEqual({ refused: 'name_reserved' });
    listings = [draftOf(B, 1, { kind: 'offsite', status: 'approved' })];
    expect(await ensure(B)).toEqual({ refused: 'own_listing' });
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
  });

  it('caps a user at five live request-less drafts', async () => {
    const others = (n: number) =>
      Array.from({ length: n }, (_, i) =>
        draftOf(B, 1, { id: `apl_other_${i}`, slug: `other-app-${i}` })
      );
    listings = others(5);
    expect(await ensure(B)).toEqual({ refused: 'draft_limit' });
    expect(create()).not.toHaveBeenCalled();
    // A draft that is submitted, or one left to expire, does not count.
    requests = [{ slug: 'other-app-0', submittedByUserId: B, status: 'pending' }];
    expect(await ensure(B)).toMatchObject({ status: 'draft' });
    listings = [...others(4), draftOf(B, 20, { id: 'apl_old', slug: 'old-app' })];
    requests = [];
    expect(await ensure(B)).toMatchObject({ status: 'draft' });
  });
});

describe('an approved app with no listing row (#12500 G1)', () => {
  it('is an update, never refused: `unlisted`, when the app is theirs', async () => {
    listingFind().mockResolvedValue(null);
    dbMock.dbWrite.appBlock.findFirst.mockResolvedValue({ id: 'ab_live' });
    const rules = { ...access(), mayShipApp: vi.fn(async () => true) };
    expect(
      await readAssistantListing({
        userId: USER,
        app: APP,
        ensure: true,
        manifest: MANIFEST,
        access: rules,
      })
    ).toEqual({ unlisted: 'approved' });
    expect(create()).not.toHaveBeenCalled();
    // Someone else's live app under the key: the name is taken.
    rules.mayShipApp.mockResolvedValue(false);
    expect(
      await readAssistantListing({
        userId: USER,
        app: APP,
        ensure: true,
        manifest: MANIFEST,
        access: rules,
      })
    ).toEqual({ refused: 'name_taken' });
  });
});
