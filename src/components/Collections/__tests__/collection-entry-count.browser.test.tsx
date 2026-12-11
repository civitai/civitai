import '@mantine/core/styles.layer.css';
import { afterEach, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { installTrpcWire, renderWithTrpcWire } from '../../../../test/trpcWireHarness';
import { AdsContext } from '~/components/Ads/AdsProvider';
import { useCollectionEntryCount } from '~/components/Collections/collection.utils';
import { CollectionSelectMode } from '~/components/Collections/components/CollectionSelectMode';
import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
import { openDialog } from '~/components/Dialog/openDialog';
import { HiddenPreferencesProvider } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import { IntersectionObserverProvider } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { MasonryProvider } from '~/components/MasonryColumns/MasonryProvider';
import { CollectionType } from '~/shared/utils/prisma/enums';

let wire: ReturnType<typeof installTrpcWire> | undefined;
afterEach(() => wire?.restore());

const collection = { id: 73, type: CollectionType.Article };

function CollectionActions() {
  const { data } = useCollectionEntryCount(collection.id);
  return (
    <>
      <p>Entries: {data ? `${data.ACCEPTED ?? 0} / ${data.max}` : 'Loading'}</p>
      <button
        type="button"
        onClick={() =>
          openDialog(async () => {
            const { default: AddOwnItemsModal } = await import(
              '~/components/Collections/AddOwnItemsModal'
            );
            return {
              default: () => (
                <HiddenPreferencesProvider>
                  <AddOwnItemsModal collectionId={collection.id} kind="Article" />
                </HiddenPreferencesProvider>
              ),
            };
          }, undefined)
        }
      >
        Open article picker
      </button>
      <AdsContext.Provider value={{ adsEnabled: false, adTagAllowed: false, useDirectAds: false }}>
        <IntersectionObserverProvider>
          <ContainerProvider containerName="collection-test">
            <MasonryProvider>
              <CollectionSelectMode
                collection={collection}
                isContest={false}
                onDone={() => undefined}
              />
            </MasonryProvider>
          </ContainerProvider>
        </IntersectionObserverProvider>
      </AdsContext.Provider>
    </>
  );
}

test('refreshes the displayed entry count after bulk add and bulk remove', async () => {
  const articles = [
    { id: 41, title: 'First article' },
    { id: 42, title: 'Second article' },
  ];
  let items: typeof articles = [];
  wire = installTrpcWire({
    'user.getSettings': () => ({}),
    'hiddenPreferences.getHidden': () => ({}),
    'event.getNavBanners': () => [],
    'article.getInfinite': () => ({ items: articles }),
    'collection.getEntryCount': () => ({ max: 2, ACCEPTED: items.length }),
    'collection.getAllCollectionItems': () => ({
      collectionItems: items.map((data) => ({ id: data.id, type: 'article', data })),
    }),
    'collection.bulkSaveItems': () => {
      items = articles;
      return { count: items.length };
    },
    'collection.removeFromCollection': () => {
      items = [];
      return { type: CollectionType.Article };
    },
  });
  renderWithTrpcWire(<CollectionActions />, {
    viewer: { id: 5, username: 'fixture' },
    flags: {},
  });

  await expect.element(page.getByText('Entries: 0 / 2')).toBeVisible();
  await page.getByRole('button', { name: 'Open article picker' }).click();
  await page.getByRole('button', { name: 'Add to collection: First article' }).click();
  await page.getByRole('button', { name: 'Add to collection: Second article' }).click();
  await page.getByRole('button', { name: 'Add 2', exact: true }).click();
  await expect.element(page.getByText('Entries: 2 / 2')).toBeVisible();

  await page.getByRole('button', { name: 'Select all loaded' }).click();
  await page.getByRole('button', { name: 'Remove', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Remove', exact: true }).click();
  await expect.element(page.getByText('Entries: 0 / 2')).toBeVisible();
  expect(wire.callsTo('collection.bulkSaveItems')).toHaveLength(1);
  expect(wire.callsTo('collection.removeFromCollection')[0]?.input).toMatchObject({
    collectionId: collection.id,
    itemIds: [41, 42],
  });
});
