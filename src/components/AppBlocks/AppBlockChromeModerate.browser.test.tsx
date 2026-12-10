import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import type * as TrpcMod from '~/utils/trpc';
import { makeTrpcProxy } from '../../../test/trpcProxyStub';

// "Moderate this app" in the ⋯ menu: moderators only (the same `isAppReviewer` gate as the
// platform nav's "Review" link), and only when the chrome knows the app (`appBlockId`). It
// links to the app's App storage tab in /apps/review.
//
// `useCurrentUser` is a mutable holder, as in AppBlockChromePlatformNav.browser.test.tsx, so one
// file drives a moderator and a non-moderator. tRPC is the shared inert proxy: nothing here
// asserts on a procedure.
const holder = vi.hoisted(() => ({ user: null as unknown }));

vi.mock('~/hooks/useCurrentUser', () => ({
  useCurrentUser: () => holder.user,
}));

vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof TrpcMod>()),
  setTrpcBatchingEnabled: vi.fn(),
  trpc: makeTrpcProxy(),
}));

// eslint-disable-next-line import/first
import { AppBlockChrome } from '~/components/AppBlocks/IframeHost';
// eslint-disable-next-line import/first
import { renderWithProviders } from '../../../test/component-setup';

// The ⋯ menu is a dropdown at desktop width (a bottom sheet below `sm`).
const DESKTOP: [number, number] = [1440, 900];
beforeEach(async () => {
  holder.user = null;
  await page.viewport(...DESKTOP);
});

// An id with a character that must be escaped, so a link built without encoding is caught.
const APP_ID = 'apb_01MOD/ERATE7';

async function openOverflow() {
  await page.getByTestId('app-block-menu-trigger').click();
  // Present for every viewer when an app id is threaded: proves the menu mounted.
  await expect
    .element(page.getByRole('menuitem', { name: 'Permissions & activity' }))
    .toBeInTheDocument();
}

describe('AppBlockChrome "Moderate this app"', () => {
  test('a moderator sees it, linking to the app’s App storage tab in /apps/review', async () => {
    holder.user = { id: 4411, username: 'mod', isModerator: true };
    renderWithProviders(
      <AppBlockChrome
        blockInstanceId="inst-mod"
        appName="App"
        slotId="app.page"
        appBlockId={APP_ID}
      />
    );
    await openOverflow();
    const item = page.getByRole('menuitem', { name: 'Moderate this app' }).element();
    expect(item.getAttribute('href')).toBe('/apps/review?tab=app-storage&app=apb_01MOD%2FERATE7');
  });

  test('a non-moderator does not see it', async () => {
    holder.user = { id: 4422, username: 'viewer', isModerator: false };
    renderWithProviders(
      <AppBlockChrome
        blockInstanceId="inst-nonmod"
        appName="App"
        slotId="app.page"
        appBlockId={APP_ID}
      />
    );
    await openOverflow();
    await expect
      .element(page.getByRole('menuitem', { name: 'Moderate this app' }))
      .not.toBeInTheDocument();
  });

  test('a signed-out viewer does not see it', async () => {
    holder.user = null;
    renderWithProviders(
      <AppBlockChrome
        blockInstanceId="inst-anon"
        appName="App"
        slotId="app.page"
        appBlockId={APP_ID}
      />
    );
    await openOverflow();
    await expect
      .element(page.getByRole('menuitem', { name: 'Moderate this app' }))
      .not.toBeInTheDocument();
  });

  test('a moderator does not see it when the chrome has no app id to link to', async () => {
    holder.user = { id: 4433, username: 'mod', isModerator: true };
    renderWithProviders(
      <AppBlockChrome blockInstanceId="inst-noid" appName="App" slotId="app.page" />
    );
    await page.getByTestId('app-block-menu-trigger').click();
    await expect.element(page.getByTestId('app-block-menu-dropdown')).toBeInTheDocument();
    await expect
      .element(page.getByRole('menuitem', { name: 'Moderate this app' }))
      .not.toBeInTheDocument();
  });
});
