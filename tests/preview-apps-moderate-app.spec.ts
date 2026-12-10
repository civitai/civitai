import { expect, test } from '@playwright/test';
import { storageStatePath } from './preview-fixtures';
import { acceptTermsForThisDomain } from './preview-tos';

/**
 * 🔴 NO `getByTestId` HERE: production builds strip `data-testid`; everything is located by role,
 * accessible name or visible text.
 *
 * Preview-e2e: the "App storage" tab of `/apps/review` (where "Moderate this app" in the app
 * chrome leads), run as `mod`, on a real production build:
 *
 *  1. `?tab=app-storage` with no app selects the tab and shows the app picker.
 *  2. Opening an app id that does not exist puts it in the URL and reaches the mounted
 *     `apps.mod.docStore.listByApp` procedure, whose answer for an unknown app is shown as the
 *     tab's load error (so the procedure is mounted and the moderator session passes its gate).
 *
 * 🔴 NO DOCUMENTS ARE LISTED OR ACTED ON HERE, deliberately. Shared documents exist only in an
 * APPROVED app's production namespace, written by a running block; this harness can submit an app
 * but never approves one (`preview-apps-review-flow.spec.ts` explains why), so it cannot seed
 * them. The list, author filter, bulk hide and action log are pinned by
 * `AppDocStoreBrowse.browser.test.tsx` (UI) and `apps-mod-doc-store.router.test.ts` (real SQL on
 * PGlite). Nothing here writes anything.
 */

const MISSING_APP = 'apb_ci_moderate_missing';

test.describe('App review page: App storage tab (mod, read only)', () => {
  test.use({ storageState: storageStatePath('mod') });

  test('picker, then an unknown app answers not found from the mounted procedure', async ({
    page,
  }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await acceptTermsForThisDomain(page);
    await page.goto('/apps/review?tab=app-storage', { waitUntil: 'domcontentloaded' });

    await expect(page.getByRole('tab', { name: 'App storage' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    await expect(page.getByText('Open an app from the “Moderate this app” item')).toBeVisible();

    await page.getByRole('textbox', { name: 'App block id' }).fill(MISSING_APP);
    await page.getByRole('button', { name: 'Open', exact: true }).click();

    await expect(page).toHaveURL(new RegExp(`[?&]app=${MISSING_APP}(&|$)`));
    await expect(page.getByText('Couldn’t load this app’s storage')).toBeVisible();
    await expect(page.getByText('app block not found')).toBeVisible();
  });
});
