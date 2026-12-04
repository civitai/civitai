import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { Prisma } from '@prisma/client';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { scanSource } from '../../../../../test/source-scan';
import {
  listingLevelAdmitsPageRun,
  pageAppRunVisibleTo,
} from '~/server/services/blocks/page-run-visibility.service';
import {
  readAppBlockListingVisibility,
  VISIBILITY_UNAVAILABLE,
} from '~/server/services/blocks/app-listing-visibility.service';
import type {
  AppListingVisibility,
  ListingAudienceFloor,
} from '~/shared/utils/app-listing-visibility';
import type { SessionUser } from '~/types/session';

/**
 * The run gate for a page app's LISTING LEVEL (`pageAppRunVisibleTo`), shared by the
 * `/apps/run/<slug>` SSR and the page-token mint.
 *
 * Before it, both surfaces checked only that the backing block was approved, so a listing
 * restricted to moderators, testers or its owner could be opened and run by anyone signed in
 * who held the slug. The expected answers below are written out literally, never derived from
 * the predicate under test.
 */

const LEVELS: AppListingVisibility[] = ['private', 'moderators', 'testers', 'public'];

/** Decide with a fixed floor; records whether the role lookup ran. */
async function decide(opts: {
  visibility: AppListingVisibility | null;
  floor: ListingAudienceFloor;
  isModerator?: boolean;
  hasRole?: boolean;
}) {
  const hasAppRole = vi.fn(async () => opts.hasRole ?? false);
  const resolveFloor = vi.fn(async () => opts.floor);
  const admitted = await listingLevelAdmitsPageRun({
    visibility: opts.visibility,
    isModerator: opts.isModerator ?? false,
    resolveFloor,
    hasAppRole,
  });
  return { admitted, hasAppRole, resolveFloor };
}

describe('listingLevelAdmitsPageRun — who may run an approved page app', () => {
  it('an UNSET level (or no listing, or the column absent) admits every viewer, as before', async () => {
    for (const floor of ['public', 'testers', 'moderators'] as const) {
      const r = await decide({ visibility: null, floor });
      expect(r.admitted).toBe(true);
      // Nothing else is consulted for the common case.
      expect(r.resolveFloor).not.toHaveBeenCalled();
      expect(r.hasAppRole).not.toHaveBeenCalled();
    }
  });

  it('🔴 a regular viewer (floor `public`) runs only a `public` listing', async () => {
    const got = Object.fromEntries(
      await Promise.all(
        LEVELS.map(async (v) => [v, (await decide({ visibility: v, floor: 'public' })).admitted])
      )
    );
    expect(got).toEqual({ private: false, moderators: false, testers: false, public: true });
  });

  it('a tester (floor `testers`) runs `testers` and `public`, not `moderators` or `private`', async () => {
    const got = Object.fromEntries(
      await Promise.all(
        LEVELS.map(async (v) => [v, (await decide({ visibility: v, floor: 'testers' })).admitted])
      )
    );
    expect(got).toEqual({ private: false, moderators: false, testers: true, public: true });
  });

  it('🔴 a moderator runs every level, `private` included', async () => {
    for (const v of LEVELS) {
      expect(
        (await decide({ visibility: v, floor: 'moderators', isModerator: true })).admitted
      ).toBe(true);
    }
  });

  it('🔴 the owner or an accepted collaborator runs every level, `private` included', async () => {
    for (const v of LEVELS) {
      expect((await decide({ visibility: v, floor: 'public', hasRole: true })).admitted).toBe(true);
    }
  });

  it('the role lookup runs only when the floor refuses (no extra read on a `public` level)', async () => {
    const pub = await decide({ visibility: 'public', floor: 'public', hasRole: true });
    expect(pub.hasAppRole).not.toHaveBeenCalled();
    const restricted = await decide({ visibility: 'moderators', floor: 'public', hasRole: false });
    expect(restricted.admitted).toBe(false);
    expect(restricted.hasAppRole).toHaveBeenCalledTimes(1);
  });
});

/** Answer only the backing-listing visibility read; every other raw read gets no rows. */
function answerListingLevel(level: string | null | 'no-row', calls: Prisma.Sql[] = []) {
  return async (query: Prisma.Sql) => {
    calls.push(query);
    if (!query.text.includes('FROM "app_listings" al')) return [];
    return level === 'no-row' ? [] : [{ visibility: level }];
  };
}

describe('readAppBlockListingVisibility — the backing listing level', () => {
  beforeEach(() => {
    dbMock.dbRead.$queryRaw.mockReset();
  });

  it('keys on `app_block_id` for an app block id, and through `block_id` for a slug', async () => {
    const calls: Prisma.Sql[] = [];
    dbMock.dbRead.$queryRaw.mockImplementation(answerListingLevel('moderators', calls));

    expect(
      await readAppBlockListingVisibility({ appBlockId: 'ab_7' }, dbMock.dbRead as never)
    ).toEqual({ available: true, visibility: 'moderators' });
    expect(calls[0].text).toContain('al."app_block_id" = $1');
    expect(calls[0].values).toEqual(['ab_7']);

    expect(
      await readAppBlockListingVisibility({ blockId: 'slug-7' }, dbMock.dbRead as never)
    ).toEqual({
      available: true,
      visibility: 'moderators',
    });
    expect(calls[1].text).toContain('JOIN "app_blocks" ab ON ab."id" = al."app_block_id"');
    expect(calls[1].text).toContain('ab."block_id" = $1');
    expect(calls[1].values).toEqual(['slug-7']);
  });

  it('no listing row reads as an unset level', async () => {
    dbMock.dbRead.$queryRaw.mockImplementation(answerListingLevel('no-row'));
    expect(
      await readAppBlockListingVisibility({ appBlockId: 'ab_7' }, dbMock.dbRead as never)
    ).toEqual({ available: true, visibility: null });
  });

  it('an unrecognised stored value fails closed to `private`', async () => {
    dbMock.dbRead.$queryRaw.mockImplementation(answerListingLevel('everyone-ish'));
    expect(
      await readAppBlockListingVisibility({ appBlockId: 'ab_7' }, dbMock.dbRead as never)
    ).toEqual({ available: true, visibility: 'private' });
  });

  it('the missing manual-apply column degrades to unavailable; any other error propagates', async () => {
    dbMock.dbRead.$queryRaw.mockRejectedValueOnce(Object.assign(new Error('x'), { code: '42703' }));
    expect(
      await readAppBlockListingVisibility({ appBlockId: 'ab_7' }, dbMock.dbRead as never)
    ).toBe(VISIBILITY_UNAVAILABLE);
    dbMock.dbRead.$queryRaw.mockRejectedValueOnce(new Error('connection reset'));
    await expect(
      readAppBlockListingVisibility({ appBlockId: 'ab_7' }, dbMock.dbRead as never)
    ).rejects.toThrow('connection reset');
  });
});

describe('pageAppRunVisibleTo — with its real floor and role lookups', () => {
  const OWNER_ID = 4101;
  const STRANGER_ID = 4202;
  const user = (id: number, isModerator = false) => ({ id, isModerator } as unknown as SessionUser);
  const level = (visibility: AppListingVisibility | null) => ({ available: true, visibility });

  beforeEach(() => {
    dbMock.dbRead.appBlock.findUnique.mockReset();
    dbMock.dbRead.appBlock.findUnique.mockResolvedValue({
      id: 'ab_7',
      app: { userId: OWNER_ID },
      appListing: null,
    });
  });

  it('🔴 refuses an anonymous viewer on a moderators-only listing, admits them on a public one', async () => {
    const args = { appBlockId: 'ab_7', viewer: undefined, db: 'read' as const };
    expect(await pageAppRunVisibleTo({ ...args, level: level('moderators') })).toBe(false);
    expect(await pageAppRunVisibleTo({ ...args, level: level('private') })).toBe(false);
    expect(await pageAppRunVisibleTo({ ...args, level: level('public') })).toBe(true);
    expect(await pageAppRunVisibleTo({ ...args, level: level(null) })).toBe(true);
  });

  it('admits a moderator on a private listing', async () => {
    expect(
      await pageAppRunVisibleTo({
        appBlockId: 'ab_7',
        viewer: user(STRANGER_ID, true),
        db: 'read',
        level: level('private'),
      })
    ).toBe(true);
  });

  it('🔴 admits the OWNER on a private listing and refuses another signed-in user', async () => {
    const args = { appBlockId: 'ab_7', db: 'read' as const, level: level('private') };
    expect(await pageAppRunVisibleTo({ ...args, viewer: user(OWNER_ID) })).toBe(true);
    expect(await pageAppRunVisibleTo({ ...args, viewer: user(STRANGER_ID) })).toBe(false);
    // The role lookup read the app the caller named, on the pool the caller named.
    expect(dbMock.dbRead.appBlock.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'ab_7' } })
    );
    expect(dbMock.dbWrite.appBlock.findUnique).not.toHaveBeenCalled();
  });
});

describe('the run gate seam — call-site ledger', () => {
  const { files, callersOf } = scanSource(process.cwd(), {
    pageAppRunVisibleTo: 'src/server/services/blocks/page-run-visibility.service.ts',
    resolvePageBlock: 'src/server/services/block-registry.service.ts',
    resolvePageBlockBySlug: 'src/server/services/block-registry.service.ts',
  });
  const RUN_SURFACES = [
    'src/pages/api/v1/block-tokens/index.ts',
    'src/pages/apps/run/[slug]/[[...path]].tsx',
  ];

  it('POSITIVE/NEGATIVE CONTROL: the scan sees the run surfaces and matches nothing absent', () => {
    expect(files).toEqual(expect.arrayContaining(RUN_SURFACES));
    expect(callersOf('pageAppRunVisibleToNoSuchThing')).toEqual([]);
  });

  it('🔴 every file that calls the approved page resolvers directly applies the level gate', () => {
    // A RELATIONSHIP, not a list of one side: the set of files calling either resolver must
    // equal the set that ask the gate. A new surface adopting either resolver without the gate
    // fails here, and so does dropping the gate from one.
    // ⚠️ SCOPE: calls INSIDE `block-registry.service.ts` are not counted (it is the resolvers'
    // home). Its one such call is `resolveBlockInstance`'s `page_` branch, which re-derives
    // buzz attribution and authorises nothing; the mint's model branch refuses a `page_` id
    // before reaching it, and that refusal is pinned BEHAVIOURALLY in `page-mint.test.ts`
    // ("a page_ id sent without entityType"), not here.
    const resolvers = [
      ...new Set([...callersOf('resolvePageBlock'), ...callersOf('resolvePageBlockBySlug')]),
    ].sort();
    expect(resolvers).toEqual([...RUN_SURFACES].sort());
    expect(callersOf('pageAppRunVisibleTo')).toEqual([...RUN_SURFACES].sort());
  });
});
