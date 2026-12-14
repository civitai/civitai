import { describe, expect, test, vi, beforeEach } from 'vitest';
import { page } from 'vitest/browser';
import type * as TrpcMod from '~/utils/trpc';
import { makeTrpcProxy } from '../../../test/trpcProxyStub';

// Part A: the app icon opens a Menu of the Civitai App PLATFORM's own pages
// (My apps / Marketplace / App activity / My builds / Review). "Review" is gated on
// the viewer's moderator flag. Part B: the ⋯ menu gains a "Permissions &
// activity" item (only when an appBlockId is threaded) that opens a per-app
// transparency drawer.
//
// AppBlockChrome calls useCurrentUser() (mod gate) — mock it with a mutable
// holder so we can drive both a non-mod and a mod viewer. The drawer body
// (mounted when opened) calls trpc hooks — mock the client so opening it is
// network-free (its data-driven behaviour is covered in
// AppPermissionsActivityDrawer.browser.test.tsx).
const holder = vi.hoisted(() => ({ user: null as unknown }));

vi.mock('~/hooks/useCurrentUser', () => ({
  useCurrentUser: () => holder.user,
}));

/**
 * 🔴 A PROXY, NOT A LITERAL — the whole `blocks` namespace here was inert fixture anyway.
 *
 * Phase 3 first patched this by hand (`useUtils` + `revokeScopes`) after `ScopeConsentList`'s
 * `useScopeRevoke` made the drawer body throw `TypeError: trpc.useUtils is not a function`, which
 * failed the one arm below on `Cannot find element with locator:
 * getByTestId('app-permissions-activity-drawer')` — a message that reads as "the menu item is
 * broken" and names nothing. Converted because this file asserts on NO tRPC spy at all: every
 * procedure it named existed solely to stop the drawer's subtree crashing, which is exactly what
 * the shared proxy does for every procedure, including the ones the next change adds. See
 * `test/trpcProxyStub.ts` for the four-time history behind it.
 */
vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof TrpcMod>()),
  setTrpcBatchingEnabled: vi.fn(),
  trpc: makeTrpcProxy(),
}));

// eslint-disable-next-line import/first
import { AppBlockChrome } from '~/components/AppBlocks/IframeHost';
// eslint-disable-next-line import/first
import { renderWithProviders } from '../../../test/component-setup';
// eslint-disable-next-line import/first
import { SessionProvider } from '~/providers/SessionProvider';

/**
 * 🔴 A DESKTOP VIEWPORT, PINNED — every render below is `slotId="app.page"`, and F3
 * gives that surface a different chrome below the `sm` breakpoint (768): no separate
 * platform-nav trigger at all, because the nav folds into the ⋮ bottom sheet.
 *
 * This file pinned no viewport before F3 and therefore inherited Vitest's default of
 * **414×896**, which is below `sm` — so without this line every test here would be
 * asserting the desktop dropdown against the mobile shell. The claims are about the
 * dropdown, so the viewport that produces a dropdown is now named. The folded-nav
 * behaviour has its own coverage in `AppBlockChromeMobileShell.browser.test.tsx`.
 */
const DESKTOP: [number, number] = [1440, 900];
beforeEach(async () => {
  holder.user = null;
  await page.viewport(...DESKTOP);
});

async function openPlatformNav() {
  await page.getByRole('button', { name: 'Apps menu' }).click();
  // "Marketplace" is present for every viewer — wait on it so the dropdown mounted.
  await expect.element(page.getByRole('menuitem', { name: 'Marketplace' })).toBeInTheDocument();
}

describe('AppBlockChrome platform-nav menu (Part A)', () => {
  test('the app icon opens a Menu of the platform routes (home / installed / submissions)', async () => {
    holder.user = { id: 1, username: 'viewer', isModerator: false };
    renderWithProviders(
      <AppBlockChrome blockInstanceId="inst-nav" appName="Budgeted Generator" slotId="app.page" />
    );
    await openPlatformNav();

    const home = page.getByRole('menuitem', { name: 'Marketplace' }).element();
    expect(home.getAttribute('href')).toBe('/apps/store');

    const installed = page.getByRole('menuitem', { name: 'App activity' }).element();
    expect(installed.getAttribute('href')).toBe('/apps/activity');

    // Was "My submissions" → `/apps/my-submissions`, then `/apps/mine`; that table is now
    // state C of the consolidated `/apps/build`, and this item was REPOINTED rather than
    // removed (removing it would delete a door out of a running app for the app's own
    // owner; leaving the old href would make every press a 301 hop). It is now labelled
    // "My builds": "My apps" names the viewer's launcher home at `/apps`.
    const mine = page.getByRole('menuitem', { name: 'My builds' }).element();
    expect(mine.getAttribute('href')).toBe('/apps/build?view=apps');

    // The home: the launcher of the apps the viewer has — the way out of a running app.
    const myApps = page.getByRole('menuitem', { name: 'My apps' }).element();
    expect(myApps.getAttribute('href')).toBe('/apps');
  });

  test('"Review" is HIDDEN for a non-moderator viewer', async () => {
    holder.user = { id: 1, username: 'viewer', isModerator: false };
    renderWithProviders(
      <AppBlockChrome blockInstanceId="inst-nonmod" appName="App" slotId="app.page" />
    );
    await openPlatformNav();
    await expect.element(page.getByRole('menuitem', { name: 'Review' })).not.toBeInTheDocument();
  });

  test('"Review" is SHOWN for a moderator and links to /apps/review', async () => {
    holder.user = { id: 2, username: 'mod', isModerator: true };
    renderWithProviders(
      <AppBlockChrome blockInstanceId="inst-mod" appName="App" slotId="app.page" />
    );
    await openPlatformNav();
    const review = page.getByRole('menuitem', { name: 'Review' }).element();
    expect(review.getAttribute('href')).toBe('/apps/review');
  });

  test('the provenance icon (role=img, "App") is preserved inside the menu trigger', async () => {
    holder.user = null;
    renderWithProviders(
      <AppBlockChrome blockInstanceId="inst-prov" appName="App" slotId="app.page" />
    );
    // The trust marker survives the icon becoming a menu trigger.
    await expect.element(page.getByRole('img', { name: 'App' })).toBeInTheDocument();
  });
});

describe('AppBlockChrome "Permissions & activity" item (Part B)', () => {
  async function openAppMenu() {
    await page.getByRole('button', { name: 'App menu' }).click();
    await expect.element(page.getByRole('menuitem', { name: 'Manage apps' })).toBeInTheDocument();
  }

  test('the ⋯ menu shows "Permissions & activity" and clicking it opens the drawer', async () => {
    holder.user = { id: 1, username: 'viewer', isModerator: false };
    renderWithProviders(
      <AppBlockChrome
        blockInstanceId="inst-perms"
        appBlockId="ab-1"
        appName="Budgeted Generator"
        slotId="app.page"
      />
    );
    await openAppMenu();
    await page.getByRole('menuitem', { name: 'Permissions & activity' }).click();
    await expect.element(page.getByTestId('app-permissions-activity-drawer')).toBeInTheDocument();
  });

  test('the "Permissions & activity" item is ABSENT when no appBlockId is threaded', async () => {
    holder.user = { id: 1, username: 'viewer', isModerator: false };
    renderWithProviders(
      <AppBlockChrome blockInstanceId="inst-noab" appName="App" slotId="app.page" />
    );
    await openAppMenu();
    await expect
      .element(page.getByRole('menuitem', { name: 'Permissions & activity' }))
      .not.toBeInTheDocument();
  });
});

// "Moderate this app": in the platform nav, a moderator's "Review" link becomes "Moderate this
// app" when the chrome knows the running app (`appBlockId`), deep-linking to that app in
// /apps/review (App content → By app). Withheld from a non-moderator and from an impersonating
// session. The impersonation is the REAL session provider seeded with `impersonatedBy`, so no
// module is mocked for it.
// An id with a character that must be escaped, so a link built without encoding is caught.
const APP_ID = 'apb_01MOD/ERATE7';

function chrome(blockInstanceId: string, appBlockId?: string) {
  return (
    <AppBlockChrome
      blockInstanceId={blockInstanceId}
      appName="App"
      slotId="app.page"
      appBlockId={appBlockId}
    />
  );
}

describe('AppBlockChrome "Moderate this app"', () => {
  test('a moderator with the app known sees it in place of Review, deep-linking to the app', async () => {
    holder.user = { id: 4411, username: 'mod', isModerator: true };
    renderWithProviders(chrome('inst-mod', APP_ID));
    await openPlatformNav();
    const item = page.getByRole('menuitem', { name: 'Moderate this app' }).element();
    expect(item.getAttribute('href')).toBe(
      '/apps/review?tab=storage-reports&view=app&app=apb_01MOD%2FERATE7'
    );
    await expect.element(page.getByRole('menuitem', { name: 'Review' })).not.toBeInTheDocument();
  });

  test('a non-moderator does not see it', async () => {
    holder.user = { id: 4422, username: 'viewer', isModerator: false };
    renderWithProviders(chrome('inst-nonmod', APP_ID));
    await openPlatformNav();
    await expect
      .element(page.getByRole('menuitem', { name: 'Moderate this app' }))
      .not.toBeInTheDocument();
  });

  test('a signed-out viewer does not see it', async () => {
    holder.user = null;
    renderWithProviders(chrome('inst-anon', APP_ID));
    await openPlatformNav();
    await expect
      .element(page.getByRole('menuitem', { name: 'Moderate this app' }))
      .not.toBeInTheDocument();
  });

  test('a moderator IMPERSONATING someone does not see it', async () => {
    holder.user = { id: 4444, username: 'mod', isModerator: true };
    renderWithProviders(
      <SessionProvider
        session={{ user: { id: 4444, username: 'mod' } as never, impersonatedBy: 4455 }}
        refetchOnWindowFocus={false}
      >
        {chrome('inst-imp', APP_ID)}
      </SessionProvider>
    );
    await openPlatformNav();
    await expect
      .element(page.getByRole('menuitem', { name: 'Moderate this app' }))
      .not.toBeInTheDocument();
  });

  test('positive control for the impersonation case: the same session WITHOUT the claim shows it', async () => {
    holder.user = { id: 4444, username: 'mod', isModerator: true };
    renderWithProviders(
      <SessionProvider
        session={{ user: { id: 4444, username: 'mod' } as never }}
        refetchOnWindowFocus={false}
      >
        {chrome('inst-noimp', APP_ID)}
      </SessionProvider>
    );
    await openPlatformNav();
    await expect
      .element(page.getByRole('menuitem', { name: 'Moderate this app' }))
      .toBeInTheDocument();
  });

  test('without an app id a moderator keeps the plain Review link', async () => {
    holder.user = { id: 4433, username: 'mod', isModerator: true };
    renderWithProviders(chrome('inst-noid'));
    await openPlatformNav();
    await expect.element(page.getByRole('menuitem', { name: 'Review' })).toBeInTheDocument();
    await expect
      .element(page.getByRole('menuitem', { name: 'Moderate this app' }))
      .not.toBeInTheDocument();
  });
});
