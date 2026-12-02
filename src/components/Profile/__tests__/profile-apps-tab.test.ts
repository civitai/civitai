import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { canOpenProfileApps, canShowProfileAppsTab } from '~/components/Profile/profile-apps-tab';

/**
 * The `/user/<name>/apps` page (`canOpenProfileApps`) opens only for a viewer who can see the app
 * store, and never on a banned account's profile. The profile "Apps" TAB (`canShowProfileAppsTab`)
 * requires that AND at least one app this viewer could find in the store, so a profile with no
 * apps shows no tab even to a viewer with store access.
 */
describe('🔴 canOpenProfileApps (the page)', () => {
  const active = { bannedAt: null };
  const banned = { bannedAt: new Date('2026-01-02T00:00:00Z') };

  it.each([
    ['appListings', { appListings: true }],
    ['appBlocks', { appBlocks: true }],
    ['appListingsPublicExternal', { appListingsPublicExternal: true }],
  ])('opens with store access through %s', (_flag, features) => {
    expect(canOpenProfileApps(features, active)).toBe(true);
  });

  it('🔴 closed without any store flag', () => {
    expect(canOpenProfileApps({}, active)).toBe(false);
    expect(
      canOpenProfileApps(
        { appListings: false, appBlocks: false, appListingsPublicExternal: false },
        active
      )
    ).toBe(false);
    expect(canOpenProfileApps(undefined, active)).toBe(false);
  });

  it('🔴 closed on a banned profile, even with store access', () => {
    expect(canOpenProfileApps({ appListings: true }, banned)).toBe(false);
  });

  it('open while the profile is still loading (no user yet) and in the SSR check (null)', () => {
    expect(canOpenProfileApps({ appListings: true }, undefined)).toBe(true);
    expect(canOpenProfileApps({ appListings: true }, null)).toBe(true);
  });
});

describe('🔴 canShowProfileAppsTab (the tab): only on a profile that has apps', () => {
  const active = { bannedAt: null };
  const banned = { bannedAt: new Date('2026-01-02T00:00:00Z') };
  const store = { appListings: true };

  it('🔴 HIDDEN on a profile with no apps, even with store access', () => {
    expect(canShowProfileAppsTab(store, active, 0)).toBe(false);
  });

  it.each([1, 3, 37])('shown with store access and %i app(s)', (count) => {
    expect(canShowProfileAppsTab(store, active, count)).toBe(true);
  });

  it('hidden while the count loads (undefined) and when the store is dark for the viewer (null)', () => {
    expect(canShowProfileAppsTab(store, active, undefined)).toBe(false);
    expect(canShowProfileAppsTab(store, active, null)).toBe(false);
  });

  it('🔴 hidden WITHOUT store access, whatever the count (never a link to a 404)', () => {
    expect(canShowProfileAppsTab({}, active, 5)).toBe(false);
    expect(canShowProfileAppsTab(undefined, active, 5)).toBe(false);
  });

  it('🔴 hidden on a banned profile, whatever the count', () => {
    expect(canShowProfileAppsTab(store, banned, 5)).toBe(false);
  });

  it.each([
    ['appListings', { appListings: true }],
    ['appBlocks', { appBlocks: true }],
    ['appListingsPublicExternal', { appListingsPublicExternal: true }],
  ])('shown with apps and store access through %s', (_flag, features) => {
    expect(canShowProfileAppsTab(features, active, 2)).toBe(true);
  });
});

/**
 * 🔒 THE SEAM. The predicate above is only half the rule: the tab shows on a profile with apps
 * only if the profile navigation hands it the RIGHT count. The type requires a third argument but
 * not which one: a constant, another user's count, or a count from some other read all
 * type-check. So this pins the relationship by source: the exact set of callers of each
 * predicate, and that the navigation's tab call takes its count from the profile overview's
 * `storeAppCount` (the track record's `appCount` for the PROFILE's user and THIS viewer, added by
 * the overview handler: `user-content-overview-apps.test.ts` drives that half), with no separate
 * track-record request. Structural only (a reformat can break it); the behaviour is the blocks
 * above and the handler test.
 */
describe('🔒 who calls the profile Apps predicates', () => {
  const SRC = path.resolve(__dirname, '../../..');
  const NAV = 'components/Profile/ProfileNavigation.tsx';
  const PAGE = 'pages/user/[username]/apps.tsx';

  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) return e.name === 'node_modules' ? [] : walk(full);
      return /\.(ts|tsx)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [full] : [];
    });
  const files = walk(SRC).map((f) => ({
    rel: path.relative(SRC, f).split(path.sep).join('/'),
    code: fs.readFileSync(f, 'utf8'),
  }));
  const callers = (fn: string) =>
    files
      .filter((f) => new RegExp(`\\b${fn}\\s*\\(`).test(f.code))
      .map((f) => f.rel)
      .filter((rel) => rel !== 'components/Profile/profile-apps-tab.ts')
      .sort();

  it('POSITIVE CONTROL: the walk reached both known callers', () => {
    const rels = new Set(files.map((f) => f.rel));
    expect(rels.has(NAV)).toBe(true);
    expect(rels.has(PAGE)).toBe(true);
  });

  it('the TAB predicate has exactly one caller: the profile navigation', () => {
    expect(callers('canShowProfileAppsTab')).toEqual([NAV]);
  });

  it('the PAGE predicate is called by the page alone', () => {
    // The navigation used it only to gate its own track-record request, which is gone: the count
    // now rides the overview, whose server side applies the store gates itself.
    expect(callers('canOpenProfileApps')).toEqual([PAGE]);
  });

  it("🔴 the navigation passes the overview's storeAppCount as the tab's count", () => {
    const code = files.find((f) => f.rel === NAV)!.code.replace(/\s+/g, ' ');
    const read = code.match(
      /const \{ data: (\w+),[^}]*\} = trpc\.userProfile\.overview\.useQuery\(\{ username \}\)/
    );
    expect(read, 'no userProfile.overview read in the navigation').toBeTruthy();
    expect(code).toMatch(
      new RegExp(
        `canShowProfileAppsTab\\(\\s*features,\\s*user,\\s*${read![1]}\\?\\.storeAppCount\\s*\\)`
      )
    );
  });

  it('🔴 the navigation makes no track-record request of its own (the count rides the overview)', () => {
    expect(files.find((f) => f.rel === NAV)!.code).not.toMatch(/getDeveloperTrackRecord/);
  });

  it('the per-viewer store count has exactly one caller: the overview handler', () => {
    // A second caller would be a second place the count is added to a payload, and the place
    // to check it is never inside a cache shared across viewers.
    // (The service file matches too: `function getStoreAppCountForViewer(` is its definition.)
    expect(callers('getStoreAppCountForViewer')).toEqual([
      'server/controllers/user-profile.controller.ts',
      'server/services/blocks/app-listing-track-record.service.ts',
    ]);
  });
});
