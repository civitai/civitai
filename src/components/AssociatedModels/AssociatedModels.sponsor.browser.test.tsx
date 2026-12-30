import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { AssociatedModels } from '~/components/AssociatedModels/AssociatedModels';
import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
import { dialogStore, useDialogStore } from '~/components/Dialog/dialogStore';
import { HiddenPreferencesProvider } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import { IntersectionObserverProvider } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { renderWithProviders } from '../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';
import { TestApp } from '../../../test/testApp';

const OWNER = 41;
const BUYER = 52;
const HOST = 74;
const flags = { sponsoredModelSlots: true };
const open = { open: true, dailyPrice: 130 };
const article = {
  resourceType: 'article',
  id: 1,
  title: 'A suggestion',
  coverImage: null,
  publishedAt: new Date('2026-01-01T00:00:00Z'),
  user: { id: OWNER, username: 'owner', image: null, deletedAt: null, cosmetics: [] },
  tags: [],
  status: 'Published',
  nsfwLevel: 1,
  isOfficial: false,
  stats: null,
};

let suggestions: unknown[];
let offer: unknown;
/** Every page the offer was asked for. */
let asked: unknown[];

function answer(path: string, input: unknown) {
  if (path === 'model.getAssociatedResourcesCardData') return suggestions;
  if (path === 'model.getAssociatedResourcesSimple') return [];
  if (path === 'hiddenPreferences.getHidden') return {};
  if (path === 'promotion.getModelOffer') {
    asked.push(input);
    return offer;
  }
  return undefined;
}

const show = (viewer: Parameters<typeof renderWithProviders>[1]) =>
  renderWithProviders(
    <ScriptedTrpcNetwork answer={answer}>
      <TestApp>
        <HiddenPreferencesProvider>
          <ContainerProvider containerName="main" style={{ width: 900 }}>
            <IntersectionObserverProvider>
              <AssociatedModels
                fromId={HOST}
                type="Suggested"
                label="Suggested Resources"
                ownerId={OWNER}
              />
            </IntersectionObserverProvider>
          </ContainerProvider>
        </HiddenPreferencesProvider>
      </TestApp>
    </ScriptedTrpcNetwork>,
    viewer
  );

const callout = page.getByRole('button', { name: 'Get your model seen here' });
const block = page.getByText('Sponsor a slot on this page, from 130 Buzz a day.');
const dialogs = () => useDialogStore.getState().dialogs.map((dialog) => dialog.props);

beforeEach(() => {
  suggestions = [article];
  offer = open;
  asked = [];
});
afterEach(() => dialogStore.closeAll());

describe('the way in to a sponsored slot', () => {
  test('is a button by the heading, and opens for this page', async () => {
    show({ user: { id: BUYER }, flags });
    await callout.click();
    expect(dialogs()).toEqual([{ hostModelId: HOST }]);
    expect(asked).toEqual([{ modelId: HOST }]);
    expect(block.elements()).toHaveLength(0);
  });

  test('is one block with the price where the page has no suggestions', async () => {
    suggestions = [];
    show({ user: { id: BUYER }, flags });
    await expect.element(block).toBeVisible();
    await page.getByRole('button', { name: 'Sponsor a slot' }).click();
    expect(dialogs()).toEqual([{ hostModelId: HOST }]);
    expect(page.getByText('Suggested Resources').elements()).toHaveLength(0);
  });

  test("a moderator gets it beside Manage on someone else's page", async () => {
    show({ user: { id: BUYER, isModerator: true }, flags });
    await expect.element(callout).toBeVisible();
    await expect
      .element(page.getByRole('button', { name: 'Manage Suggested Resources' }))
      .toBeVisible();
  });

  test.each([
    ['the page owner', { user: { id: OWNER }, flags }],
    ['a signed-out visitor', { flags }],
    ['a member without the flag', { user: { id: BUYER } }],
  ])('is neither shown to nor looked up for %s', async (_name, viewer) => {
    show(viewer);
    await expect.element(page.getByText('A suggestion')).toBeInTheDocument();
    expect(callout.elements()).toHaveLength(0);
    expect(asked).toEqual([]);
  });

  test('is not shown on a page that is not taking them', async () => {
    offer = { open: false, reason: 'This creator is not taking model promotions.' };
    show({ user: { id: BUYER }, flags });
    await expect.element(page.getByText('A suggestion')).toBeInTheDocument();
    await expect.poll(() => asked).toHaveLength(1);
    expect(callout.elements()).toHaveLength(0);
  });
});
