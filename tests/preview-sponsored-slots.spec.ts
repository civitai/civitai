import fs from 'fs';
import path from 'path';
import type { Page, Route } from '@playwright/test';
import { expect, test } from '@playwright/test';
import superjson from 'superjson';
import { PREVIEW_USERS, storageStatePath } from './preview-fixtures';
import { acceptTermsForThisDomain } from './preview-tos';
import { trpcMutation, trpcQuery } from './preview-trpc';

/**
 * TEMPORARY: photographs the sponsored model slot flow on this PR's preview. Delete before merge.
 *
 * It needs a rated model with a visible image, which a preview cannot make (uploads are never
 * scanned there), so one dev-database model is lent to the buyer for the run. Without the loan the
 * first step fails and nothing is bought.
 *
 * Buyer: tester. Page owner: gold. Buzz is the dev ledger's.
 */

const PROMOTED_MODEL_ID = 1505;
const HOST_MODEL_NAME = 'Watercolor Landscapes';
const DAILY_PRICE = 100;
const DECLINE_FEE_PERCENT = 10;
const DECLINE_FEE = 10;

const OUT_DIR = path.join('test-results', 'shots-13081');
const COPY_WINDOW_MS = 5 * 60_000;
/** One-time tips that would cover the page. Ids from src/components/Alerts/notice-registry.ts. */
const SITE_TIPS = [
  'nav-customize-notice',
  'yellow-buzz-migration',
  'remix-gallery-explainer',
  'first-model-published',
];

type Ledger = {
  transactions: { amount: number; description?: string | null; date: string }[];
};

const save = (name: string, value: unknown) =>
  fs.writeFileSync(path.join(OUT_DIR, name), JSON.stringify(value, null, 2));

const shot = (page: Page, name: string) => page.screenshot({ path: path.join(OUT_DIR, name) });

async function openPage(page: Page, url: string) {
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => undefined);
}

/** The buyer's or owner's own ledger rows from this run, oldest first. */
async function ledgerSince(page: Page, accountId: number, since: number) {
  const rows: (Ledger['transactions'][number] & { accountType: string })[] = [];
  for (const accountType of ['yellow', 'green']) {
    const { transactions } = await trpcQuery<Ledger>(page.request, 'buzz.getAccountTransactions', {
      accountId,
      accountType,
      limit: 50,
    });
    for (const { amount, description, date } of transactions)
      if (
        new Date(date).getTime() >= since &&
        /model promotion|promoted a model/i.test(description ?? '')
      )
        rows.push({ accountType, amount, description, date });
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Previews cannot deliver notifications, so the list call is answered with one row shaped like the
 * processor's `details`. The page's own code turns it into the message.
 */
async function answerNotifications(page: Page, item: Record<string, unknown>) {
  const data = { items: [item] };
  const answer = { result: { data: superjson.serialize(data) } };
  await page.route(/\/api\/trpc\/[^?]*notification\.getAllByUser/, async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.searchParams.get('batch') !== '1') return route.fulfill({ json: answer });

    // Ask for the plain array form, swap our answer in, then reply in the form the client asked for.
    const headers = { ...request.headers() };
    const streamed = headers['trpc-accept'] === 'application/jsonl';
    delete headers['trpc-accept'];
    const response = await route.fetch({ headers });
    const body = (await response.json()) as unknown[];
    const procedures = url.pathname.split('/api/trpc/')[1].split(',');
    procedures.forEach((name, index) => {
      if (name === 'notification.getAllByUser') body[index] = answer;
    });
    if (!streamed) return route.fulfill({ json: body });
    // A streamed batch is one superjson line, each entry wrapped as [[value]].
    const head = Object.fromEntries(
      body.map((entry, index) => {
        const reply = entry as { result?: { data: Parameters<typeof superjson.deserialize>[0] } };
        const value = reply.result
          ? { result: { data: superjson.deserialize(reply.result.data) } }
          : entry;
        return [index, [[value]]];
      })
    );
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: `${JSON.stringify(superjson.serialize(head))}\n`,
    });
  });
}

/** Records the tips as read, as their own X does, and closes the nav tip if it still opens. */
async function dismissTips(page: Page) {
  for (const alertId of SITE_TIPS)
    await trpcMutation(page.request, 'user.dismissAlert', { alertId });
  const tip = page.getByRole('dialog').filter({ hasText: 'Make this nav yours' });
  await page.addLocatorHandler(tip, () => tip.getByRole('button', { name: 'Dismiss' }).click());
}

async function requestSlot(page: Page, hostId: number, shots?: { menu: string; checkout: string }) {
  await openPage(page, `/models/${PROMOTED_MODEL_ID}`);
  await page.getByRole('button', { name: 'Model options' }).first().click();
  const item = page.getByRole('menuitem', { name: 'Sponsor a slot' });
  await expect(item).toBeVisible();
  await item.hover();
  if (shots) await shot(page, shots.menu);
  await item.click();

  const dialog = page.getByRole('dialog').filter({ hasText: 'Which model page?' });
  await dialog.getByLabel('Which model page?').fill(String(hostId));
  await expect(dialog.getByText(`${DAILY_PRICE} Buzz in total`)).toBeVisible({ timeout: 30_000 });
  await expect(dialog.getByText(`they keep ${DECLINE_FEE_PERCENT}%`)).toBeVisible();
  const buy = dialog.getByRole('button', { name: /^Sponsor/ });
  await expect(buy).toBeEnabled({ timeout: 30_000 });
  if (shots) await shot(page, shots.checkout);
  await buy.click();
  await expect(page.getByText('Request sent')).toBeVisible({ timeout: 60_000 });
}

test.describe('sponsored model slot walkthrough', () => {
  // A retry would buy again.
  test.describe.configure({ retries: 0 });

  test('request, decline with refund, accept, card on the page', async ({ browser }) => {
    test.setTimeout(COPY_WINDOW_MS + 12 * 60_000);
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const startedAt = Date.now() - 5_000;
    const viewport = { width: 1280, height: 900 };
    const buyerContext = await browser.newContext({
      storageState: storageStatePath('tester'),
      viewport,
    });
    const ownerContext = await browser.newContext({
      storageState: storageStatePath('gold'),
      viewport,
    });
    const buyer = await buyerContext.newPage();
    const owner = await ownerContext.newPage();

    // A stuck step fails while there is still time to photograph it and read the ledger.
    for (const page of [buyer, owner]) page.setDefaultTimeout(60_000);

    try {
      for (const page of [buyer, owner]) {
        await openPage(page, '/');
        await acceptTermsForThisDomain(page);
        await dismissTips(page);
      }

      const lent = await trpcQuery<{ user?: { id: number } }>(buyer.request, 'model.getById', {
        id: PROMOTED_MODEL_ID,
      });
      expect(lent.user?.id, 'the lent model belongs to the buyer').toBe(PREVIEW_USERS.tester.id);

      const host = await trpcMutation<{ id: number }>(owner.request, 'model.upsert', {
        name: HOST_MODEL_NAME,
        type: 'Checkpoint',
        uploadType: 'Created',
        status: 'Draft',
      });
      const version = await trpcMutation<{ id: number }>(owner.request, 'modelVersion.upsert', {
        modelId: host.id,
        name: 'v1.0',
        baseModel: 'SD 1.5',
      });
      await trpcMutation(owner.request, 'model.publish', { id: host.id, versionIds: [version.id] });
      save('host.json', { hostModelId: host.id, hostVersionId: version.id });
      await trpcMutation(owner.request, 'placement.setSpace', {
        surface: 'modelPromotion',
        entityType: 'user',
        entityId: PREVIEW_USERS.gold.id,
        mode: 'review',
        price: DAILY_PRICE,
        declineFeePercent: DECLINE_FEE_PERCENT,
      });

      await requestSlot(buyer, host.id, {
        menu: '01-menu-item.png',
        checkout: '02-checkout.png',
      });

      const [pending] = await trpcQuery<{ id: number; amount: number }[]>(
        owner.request,
        'promotion.getPending',
        { surface: 'modelPromotion' }
      );
      expect(pending?.amount).toBe(DAILY_PRICE);

      await answerNotifications(owner, {
        id: 1,
        type: 'model-promotion-pending',
        category: 'Creator',
        createdAt: new Date(),
        cursorAt: new Date().toISOString(),
        read: false,
        details: {
          placementId: pending.id,
          modelId: host.id,
          modelName: HOST_MODEL_NAME,
          placerId: PREVIEW_USERS.tester.id,
          placerUsername: PREVIEW_USERS.tester.username,
          amount: pending.amount,
        },
      });
      await openPage(owner, `/models/${host.id}`);
      await owner.getByRole('button', { name: 'Notifications' }).first().click();
      const notice = owner.getByText('wants to sponsor a slot on your model page');
      await expect(notice).toBeVisible({ timeout: 30_000 });
      await owner.waitForTimeout(500);
      await shot(owner, '03-owner-notification.png');
      await notice.click();
      await owner.waitForURL(/\/user\/placements\?.*type=promotion/, { timeout: 60_000 });

      const decline = owner.getByRole('button', { name: 'Decline' });
      await expect(decline).toBeVisible({ timeout: 30_000 });
      await owner.waitForTimeout(1_000);
      await shot(owner, '04-owner-review.png');
      await decline.click();
      await expect(owner.getByText('Declined', { exact: true })).toBeVisible({ timeout: 60_000 });
      await shot(owner, '05-owner-declined.png');

      await openPage(buyer, '/user/placements?type=promotion&tab=sent');
      await expect(buyer.getByText('Declined', { exact: true }).first()).toBeVisible();
      await shot(buyer, '06-buyer-declined.png');

      let ledger: Awaited<ReturnType<typeof ledgerSince>> = [];
      await expect
        .poll(
          async () => {
            ledger = await ledgerSince(buyer, PREVIEW_USERS.tester.id, startedAt);
            return ledger.some((row) =>
              /^Refund: your model promotion/i.test(row.description ?? '')
            );
          },
          { timeout: 60_000, intervals: [3_000] }
        )
        .toBe(true)
        .finally(() => save('ledger-buyer-after-decline.json', ledger))
        // Reported below without stopping, so the accept half is still photographed.
        .catch(() => undefined);
      const refund = ledger.find((row) => /^Refund: your model/i.test(row.description ?? ''));
      expect
        .soft(Math.abs(refund?.amount ?? 0), 'refund after the decline')
        .toBe(DAILY_PRICE - DECLINE_FEE);

      await requestSlot(buyer, host.id);
      await openPage(owner, '/user/placements?type=promotion&tab=received');
      await owner.getByRole('button', { name: 'Accept' }).click();
      await expect(owner.getByText('Accepted', { exact: true })).toBeVisible({ timeout: 60_000 });
      await shot(owner, '07-owner-accepted.png');

      await openPage(buyer, '/user/placements?type=promotion&tab=sent');
      await expect(buyer.getByText('Running', { exact: true }).first()).toBeVisible();
      await shot(buyer, '08-buyer-running.png');

      await openPage(owner, `/models/${host.id}`);
      const card = owner.getByRole('button', { name: /^Sponsored: why am I seeing this/ });
      await expect(async () => {
        await owner.mouse.wheel(0, 700);
        await expect(card).toBeVisible({ timeout: 2_000 });
      }).toPass({ timeout: 60_000 });
      await card.scrollIntoViewIfNeeded();
      await owner.waitForTimeout(2_500);
      await shot(owner, '09-card-on-model-page.png');
      await card.click();
      await owner.waitForTimeout(500);
      await shot(owner, '10-card-explained.png');
    } catch (error) {
      await shot(buyer, 'failure-buyer.png').catch(() => undefined);
      await shot(owner, 'failure-owner.png').catch(() => undefined);
      fs.writeFileSync(path.join(OUT_DIR, 'failure.txt'), String(error));
      throw error;
    } finally {
      for (const [name, page, id] of [
        ['buyer', buyer, PREVIEW_USERS.tester.id],
        ['owner', owner, PREVIEW_USERS.gold.id],
      ] as const)
        await ledgerSince(page, id, startedAt)
          .then((rows) => save(`ledger-${name}.json`, rows))
          .catch((error) => save(`ledger-${name}.json`, { error: String(error) }));
      fs.writeFileSync(path.join(OUT_DIR, 'done'), '');
      await new Promise((resolve) => setTimeout(resolve, COPY_WINDOW_MS));
      await buyerContext.close();
      await ownerContext.close();
    }
  });
});
