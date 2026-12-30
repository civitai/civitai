import fs from 'fs';
import path from 'path';
import type { Page } from '@playwright/test';
import { expect, test } from '@playwright/test';
import { storageStatePath } from './preview-fixtures';
import { acceptTermsForThisDomain } from './preview-tos';
import { trpcMutation } from './preview-trpc';

/**
 * TEMPORARY: photographs a sponsored card that is already running on the dev database, and the
 * buyer's refund row. Buys nothing. Delete before merge.
 */
const HOST_MODEL_ID = 3095861;
const OUT_DIR = path.join('test-results', 'shots-13081');
const COPY_WINDOW_MS = 5 * 60_000;
/** One-time tips that would cover the page. Ids from src/components/Alerts/notice-registry.ts. */
const SITE_TIPS = [
  'nav-customize-notice',
  'yellow-buzz-migration',
  'remix-gallery-explainer',
  'first-model-published',
];

const shot = (page: Page, name: string) => page.screenshot({ path: path.join(OUT_DIR, name) });

async function openPage(page: Page, url: string) {
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => undefined);
}

test.describe('sponsored card photographs', () => {
  test.describe.configure({ retries: 0 });

  test('the label on the card, and the refund', async ({ browser }) => {
    test.setTimeout(COPY_WINDOW_MS + 6 * 60_000);
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const context = await browser.newContext({
      storageState: storageStatePath('tester'),
      viewport: { width: 1280, height: 900 },
    });
    const page = await context.newPage();
    page.setDefaultTimeout(60_000);
    const failures: string[] = [];
    // Each picture is taken even when another one fails.
    const step = async (name: string, run: () => Promise<void>) => {
      try {
        await run();
      } catch (error) {
        failures.push(`${name}: ${error}`);
        await shot(page, `failure-${name}.png`).catch(() => undefined);
      }
    };

    await step('setup', async () => {
      await openPage(page, '/');
      await acceptTermsForThisDomain(page);
      for (const alertId of SITE_TIPS)
        await trpcMutation(page.request, 'user.dismissAlert', { alertId });
      const tip = page.getByRole('dialog').filter({ hasText: 'Make this nav yours' });
      await page.addLocatorHandler(tip, () => tip.getByRole('button', { name: 'Dismiss' }).click());
    });

    await step('card', async () => {
      await openPage(page, `/models/${HOST_MODEL_ID}`);
      const label = page.getByRole('button', { name: /^Sponsored: why am I seeing this/ });
      await expect(async () => {
        await page.mouse.wheel(0, 700);
        await expect(label).toBeVisible({ timeout: 2_000 });
      }).toPass({ timeout: 60_000 });
      await label.scrollIntoViewIfNeeded();
      await page.waitForTimeout(2_500);
      await shot(page, '11-card-label-fixed.png');
      await label.click();
      await page.waitForTimeout(500);
      await shot(page, '12-card-label-explained.png');
    });

    await step('refund', async () => {
      await openPage(page, '/user/transactions?accountType=green');
      const refund = page.getByText(/^Refund: your model/i).first();
      await expect(refund).toBeVisible();
      await refund.scrollIntoViewIfNeeded();
      await page.waitForTimeout(1_000);
      await shot(page, '13-buyer-refund.png');
    });

    fs.writeFileSync(path.join(OUT_DIR, 'failures.txt'), failures.join('\n'));
    fs.writeFileSync(path.join(OUT_DIR, 'done'), '');
    await new Promise((resolve) => setTimeout(resolve, COPY_WINDOW_MS));
    await context.close();
    expect(failures).toEqual([]);
  });
});
