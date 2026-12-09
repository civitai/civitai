import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type * as FliptClient from '~/server/flipt/client';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * `appListings.getReleaseNotes` — the store's "What's new" — through the router, with the store
 * detail's own visibility gate REAL (`resolveStoreVisibleListingRef` → the row gate). Only the
 * process boundaries are stubbed: Flipt (every flag on unless a case turns one off) and the
 * database, answered per listing from the fixtures below.
 *
 * A listing that the store would not show must get `null` even when its approved versions have
 * notes; the gate, not a plain slug lookup, decides.
 */

const flags = vi.hoisted(() => ({ off: new Set<string>() }));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: vi.fn(async (flag: string) => !flags.off.has(flag)),
}));

const { appListingsRouter } = await import('../app-listings.router');

const VISIBLE = 'apl_rn_visible_0001';
const PENDING_LISTING = 'apl_rn_pending_0002';
const SHADOW = 'apl_rn_shadow_0003';
const NOTES_TEXT = 'Connect login now remembers you.';

/** The store row `loadStoreVisibleListingRow` reads, by slug. */
const LISTINGS: Record<string, Record<string, unknown>> = {
  'notes-visible': { id: VISIBLE, status: 'approved', revisionOfId: null },
  'notes-pending': { id: PENDING_LISTING, status: 'pending', revisionOfId: null },
  'rev-notes-shadow': { id: SHADOW, status: 'approved', revisionOfId: VISIBLE },
};
const rowFor = (slug: string): Record<string, unknown> | null => {
  const own = LISTINGS[slug];
  return own
    ? {
        serialId: 1,
        kind: 'offsite',
        slug,
        name: 'Notes App',
        tagline: null,
        description: null,
        category: null,
        contentRating: 'g',
        externalUrl: 'https://notes.example/',
        connectClientId: null,
        appBlockId: null,
        icon: null,
        cover: null,
        user: { id: 7, username: 'notes-dev', image: null },
        updatedAt: new Date('2026-12-01T00:00:00Z'),
        connectRequestedScopes: null,
        appBlock: null,
        ...own,
      }
    : null;
};

const ctx = {
  acceptableOrigin: true,
  user: { id: 990000501, username: 'notes-mod', isModerator: true },
  apiKeyId: null,
  tokenScope: TokenScope.Full,
  req: { headers: { host: 'example.test' } },
  res: { setHeader: () => undefined },
  features: {},
};

beforeEach(() => {
  vi.clearAllMocks();
  flags.off.clear();
  const read = dbMock.dbRead as unknown as Record<string, Record<string, ReturnType<typeof vi.fn>>>;
  read.appListing.findFirst.mockImplementation(
    async (a: { where: { slug?: string; revisionOfId?: null } }) => {
      const row = a.where.slug ? rowFor(a.where.slug) : null;
      // The query itself asks for `revisionOfId: null`, as Postgres would answer it.
      return row && (a.where.revisionOfId !== null || row.revisionOfId == null) ? row : null;
    }
  );
  (dbMock.dbRead as unknown as { $queryRaw: ReturnType<typeof vi.fn> }).$queryRaw.mockResolvedValue(
    [{ visibility: null }]
  );
  read.appListing.findUnique.mockImplementation(async (a: { where: { id: string } }) =>
    [VISIBLE, PENDING_LISTING, SHADOW].includes(a.where.id)
      ? { id: a.where.id, kind: 'offsite', appBlockId: null }
      : null
  );
  // Every listing has an approved request with notes: only the gate can keep them off the page.
  read.appListingPublishRequest.findMany.mockImplementation(
    async (a: { where: { appListingId: string } }) => [
      { id: `alpr_${a.where.appListingId}`, reviewedAt: new Date('2026-11-02T00:00:00Z') },
    ]
  );
  read.appReleaseNote.findMany.mockImplementation(
    async (a: { where: { publishRequestId: { in: string[] } } }) =>
      a.where.publishRequestId.in.map((publishRequestId) => ({
        publishRequestId,
        developerNotes: NOTES_TEXT,
        generatedNotes: null,
      }))
  );
});

const call = (slug: string) =>
  appListingsRouter.createCaller(ctx as never).getReleaseNotes({ slug });

describe('appListings.getReleaseNotes — the store-visibility gate', () => {
  it('a store-visible listing returns its approved notes', async () => {
    expect(await call('notes-visible')).toEqual({
      current: {
        publishRequestId: `alpr_${VISIBLE}`,
        version: null,
        approvedAt: '2026-11-02T00:00:00.000Z',
        text: NOTES_TEXT,
        source: 'developer',
      },
      earlier: [],
    });
  });

  it('🔴 an unapproved listing returns null even though it has approved notes', async () => {
    expect(await call('notes-pending')).toBeNull();
  });

  it('🔴 a revision shadow (never public) returns null even though it has approved notes', async () => {
    expect(await call('rev-notes-shadow')).toBeNull();
  });

  it('flag off: null, with no listing read', async () => {
    flags.off.add('app-release-notes');
    const read = dbMock.dbRead as unknown as Record<
      string,
      Record<string, ReturnType<typeof vi.fn>>
    >;
    expect(await call('notes-visible')).toBeNull();
    expect(read.appListing.findFirst).not.toHaveBeenCalled();
    expect(read.appListing.findUnique).not.toHaveBeenCalled();
  });
});
