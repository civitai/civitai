import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { DialogProvider } from '~/components/Dialog/DialogProvider';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { ModelPromotionModal } from '~/components/Promotion/ModelPromotionModal';
import { renderWithProviders } from '../../../test/component-setup';
import { ScriptedTrpcNetwork, scriptedError } from '../../../test/scriptedTrpcNetwork';
import { TestApp } from '../../../test/testApp';

const HOST = 74;
const catalogue = [
  { id: 85, name: 'Autumn Ink', type: 'LORA', reason: null },
  { id: 96, name: 'Night Market', type: 'LORA', reason: "This page doesn't show its rating" },
];

/** The daily price the page has now, and the inputs each call was sent. */
let price: number;
let models: typeof catalogue;
let searched: unknown[];
let bought: unknown[];

function answer(path: string, input: unknown) {
  if (path === 'promotion.getModelOffer')
    return {
      open: true,
      modelId: HOST,
      name: 'Watercolor Landscapes',
      ownerId: 41,
      ownerUsername: 'brushwork',
      dailyPrice: price,
      declineFeePercent: 10,
      declineFees: { 1: 13, 3: 39, 7: 91 },
    };
  if (path === 'promotion.getPromotableModels') {
    searched.push(input);
    return models;
  }
  if (path === 'promotion.createModelPromotion') {
    bought.push(input);
    return scriptedError('BAD_REQUEST', 'promotion: the price changed');
  }
  if (path === 'buzz.getUserMultipliers') return {};
  if (path.startsWith('buzz.')) return { yellow: 5000, green: 5000, blue: 5000 };
  return undefined;
}

const open = () => {
  renderWithProviders(
    <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
      <TestApp>
        <DialogProvider />
      </TestApp>
    </ScriptedTrpcNetwork>,
    { user: { id: 52 }, flags: { buzz: true } }
  );
  dialogStore.trigger({ component: ModelPromotionModal, props: { hostModelId: HOST } });
};
const buy = page.getByRole('button', { name: /Sponsor/ });
const box = page.getByRole('textbox', { name: 'Your model' });

beforeEach(() => {
  price = 130;
  models = catalogue;
  searched = [];
  bought = [];
});
afterEach(() => dialogStore.closeAll());

describe('sponsoring a slot on a page', () => {
  test('names the page, and sends the picked model, run length and shown terms to the purchase', async () => {
    open();
    await expect
      .element(
        page.getByText('Show your model, marked Sponsored, on Watercolor Landscapes by brushwork.')
      )
      .toBeVisible();
    await expect.element(buy).toBeDisabled();

    await page.getByRole('button', { name: /Autumn Ink/ }).click();
    await page.getByText('3 days').click();
    await buy.click();
    await expect
      .poll(() => bought)
      .toEqual([
        {
          modelId: HOST,
          promotedModelId: 85,
          days: 3,
          expectedPrice: 130,
          expectedDeclineFeePercent: 10,
        },
      ]);
  });

  test("a model the page can't take stays listed with the reason, and can't be picked", async () => {
    open();
    const row = page.getByRole('button', { name: /Night Market/ });
    await expect.element(row).toBeDisabled();
    await expect.element(page.getByText("This page doesn't show its rating")).toBeVisible();
  });

  test('searches what was typed, and Change goes back to the list', async () => {
    open();
    await userEvent.fill(box, ' ink ');
    await expect.poll(() => searched.at(-1)).toEqual({ hostModelId: HOST, query: 'ink' });
    await page.getByRole('button', { name: /Autumn Ink/ }).click();
    expect(page.getByText('Night Market').elements()).toHaveLength(0);
    await page.getByRole('button', { name: 'Change' }).click();
    await expect.element(page.getByText('Night Market')).toBeVisible();
    await expect.element(buy).toBeDisabled();
  });

  test('someone with nothing published is told to publish first, with nothing to buy', async () => {
    models = [];
    open();
    await expect.element(page.getByRole('link', { name: 'Publish a model' })).toBeVisible();
    expect(buy.elements()).toHaveLength(0);
  });

  test('a model published since the dialog was last open is offered', async () => {
    models = [];
    open();
    await expect.element(page.getByRole('link', { name: 'Publish a model' })).toBeVisible();
    dialogStore.closeAll();
    await expect.poll(() => page.getByRole('dialog').elements()).toHaveLength(0);

    models = catalogue;
    dialogStore.trigger({ component: ModelPromotionModal, props: { hostModelId: HOST } });
    await expect.element(page.getByRole('button', { name: /Autumn Ink/ })).toBeVisible();
  });

  test('a search with no match says so', async () => {
    open();
    await expect.element(page.getByText('Your 2 newest models')).toBeVisible();
    models = [];
    await userEvent.fill(box, 'zzz');
    await expect.element(page.getByText('None of your models match that.')).toBeVisible();
    await expect.element(buy).toBeDisabled();
  });

  // Offers are cached for the whole visit, so without the refetch a retry would resend the old price.
  test('a purchase refused for a moved price shows the new one', async () => {
    open();
    await page.getByRole('button', { name: /Autumn Ink/ }).click();
    await expect.element(page.getByText(/130 Buzz a day/)).toBeVisible();
    price = 170;
    await buy.click();
    await expect.element(page.getByText(/170 Buzz a day/)).toBeVisible();
  });
});
