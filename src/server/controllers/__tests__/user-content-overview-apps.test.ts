import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@prisma/client';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type * as FliptClient from '~/server/flipt/client';
import type { Context } from '~/server/createContext';
import { getUserContentOverviewHandler } from '~/server/controllers/user-profile.controller';
import { userImageVideoCountCache } from '~/server/redis/caches';

/**
 * The profile overview's `storeAppCount`: how many of the profile's apps THIS viewer could find in
 * the store. The profile navigation shows its Apps tab from it (`canShowProfileAppsTab`), in place
 * of the separate `appListings.getDeveloperTrackRecord` request it used to make.
 *
 * 🔴 PER VIEWER. The overview's other counts come from a cache shared by every viewer of a
 * variant, so a count that depends on the viewer's store access and audience floor must be added
 * after it. Driven here with two viewers of the SAME profile, back to back: one the store is dark
 * for, one it is open to, and a moderator whose floor admits moderator-only listings.
 *
 * Only Flipt (a test boundary) is mocked; the store gates and the track-record statement are real.
 */

const { OWNER, STORE_VIEWER, DARK_VIEWER, MOD } = vi.hoisted(() => ({
  OWNER: 42,
  STORE_VIEWER: 51,
  DARK_VIEWER: 52,
  MOD: 53,
}));

// The store flag (`app-listings`) is on for STORE_VIEWER and MOD only; every other flag is off.
vi.mock('~/server/flipt/client', async (importOriginal) => {
  const on = (key: string, entityId?: string) =>
    key === 'app-listings' && (entityId === String(STORE_VIEWER) || entityId === String(MOD));
  return {
    ...(await importOriginal<typeof FliptClient>()),
    ensureFliptInitialized: async () => undefined,
    isFlipt: async (key: string, entityId?: string) => on(key, entityId),
    isFliptSync: (key: string, entityId?: string) => on(key, entityId),
    readFliptBoolean: async (key: string, entityId?: string) => on(key, entityId),
  };
});

/**
 * The track-record statement is the only one selecting `"appCount"`. Other overview reads call
 * `$queryRaw` as a tagged template, whose first argument is a strings array, not a `Prisma.Sql`.
 */
const isTrackRecord = (sql: Prisma.Sql) =>
  typeof sql?.sql === 'string' && sql.sql.includes('"appCount"');
const trackRecordCalls = () =>
  dbMock.dbRead.$queryRaw.mock.calls
    .map(([sql]) => sql as unknown as Prisma.Sql)
    .filter(isTrackRecord);

// Distinct from every id above and from 0/1, so a constant or a wrong field cannot pass.
const APPS = 7;

beforeEach(() => {
  dbMock.dbRead.user.findUnique.mockResolvedValue({ id: OWNER } as never);
  vi.spyOn(userImageVideoCountCache, 'fetch').mockResolvedValue({
    [OWNER]: { id: OWNER, imageCount: 3, videoCount: 2, audioCount: 0 },
  });
  dbMock.dbRead.$queryRaw.mockClear();
  dbMock.dbRead.$queryRaw.mockImplementation((async (sql: Prisma.Sql) =>
    isTrackRecord(sql) ? [{ appCount: APPS, reviewCount: 0 }] : []) as never);
});
afterEach(() => {
  vi.restoreAllMocks();
});

const viewer = (id: number, isModerator = false) =>
  ({
    user: { id, isModerator, username: `viewer${id}` },
    domain: 'blue',
    req: { headers: { host: 'civitai.com' } },
    features: {},
  } as unknown as Context);
const overviewFor = (ctx: Context) =>
  getUserContentOverviewHandler({ input: { username: 'owner' } as never, ctx });

describe("🔴 a profile overview's storeAppCount", () => {
  it('is the track record count for a viewer the store is open to', async () => {
    const overview = await overviewFor(viewer(STORE_VIEWER));
    expect(overview?.storeAppCount).toBe(APPS);
    const calls = trackRecordCalls();
    expect(calls).toHaveLength(1);
    // Counted for the PROFILE's user, not the viewer's.
    expect(calls[0]!.values).toContain(OWNER);
    expect(calls[0]!.values).not.toContain(STORE_VIEWER);
  });

  it('is null, with no count read, for a viewer the store is dark for', async () => {
    const overview = await overviewFor(viewer(DARK_VIEWER));
    expect(overview?.storeAppCount).toBeNull();
    expect(trackRecordCalls()).toHaveLength(0);
    // The rest of the overview is unaffected.
    expect(overview).toMatchObject({ imageCount: 3, videoCount: 2 });
  });

  it('🔴 differs between two viewers of the same profile, back to back (never one shared answer)', async () => {
    expect((await overviewFor(viewer(STORE_VIEWER)))?.storeAppCount).toBe(APPS);
    expect((await overviewFor(viewer(DARK_VIEWER)))?.storeAppCount).toBeNull();
    expect((await overviewFor({ domain: 'blue' } as unknown as Context))?.storeAppCount).toBeNull();
  });

  it("🔴 counts at the viewer's own audience floor: a moderator's admits moderator-only listings", async () => {
    await overviewFor(viewer(STORE_VIEWER));
    await overviewFor(viewer(MOD, true));
    const [plain, mod] = trackRecordCalls();
    expect(plain!.values).not.toContain('moderators');
    expect(mod!.values).toContain('moderators');
  });

  it('a failed count hides the tab (null) instead of failing the overview', async () => {
    dbMock.dbRead.$queryRaw.mockImplementation((async (sql: Prisma.Sql) => {
      if (isTrackRecord(sql)) throw new Error('connection reset');
      return [];
    }) as never);
    const overview = await overviewFor(viewer(STORE_VIEWER));
    expect(overview?.storeAppCount).toBeNull();
    expect(overview).toMatchObject({ imageCount: 3, videoCount: 2 });
  });
});
