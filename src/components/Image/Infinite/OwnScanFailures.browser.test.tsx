import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import {
  OwnScanFailuresSummary,
  useOwnScanFailures,
} from '~/components/Image/Infinite/OwnScanFailures';
import { MediaType } from '~/shared/utils/prisma/enums';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';

const PINNED_IDS = [20, 19, 18, 17, 16, 15, 14, 13];
const REST_IDS = [12, 11];
const PINNED_CURSOR = 13;

type PageInput = { limit?: number; cursor?: number };
let requests: PageInput[] = [];
beforeEach(() => {
  requests = [];
});

// The network boundary: what the server answers for the pinned page and for the rest.
function answer(path: string, input: unknown) {
  if (path !== 'image.getOwnScanFailures') return undefined;
  const { cursor } = input as PageInput;
  requests.push(input as PageInput);
  if (cursor === undefined)
    return { items: PINNED_IDS.map((id) => ({ id })), nextCursor: PINNED_CURSOR, count: 10 };
  if (cursor === PINNED_CURSOR)
    return { items: REST_IDS.map((id) => ({ id })), nextCursor: undefined };
  return undefined;
}

const renderPinned = () =>
  renderWithProviders(
    // The app's global staleTime, so a remount or toggle refetches only what the app would.
    <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
      <Pinned />
    </ScriptedTrpcNetwork>
  );

function Pinned() {
  const { images, count, expanded, onToggle } = useOwnScanFailures({
    type: MediaType.image,
    enabled: true,
  });
  return (
    <>
      {count > 0 && (
        <OwnScanFailuresSummary count={count} expanded={expanded} onToggle={onToggle} />
      )}
      <ul>
        {images.map((image) => (
          <li key={image.id}>{image.id}</li>
        ))}
      </ul>
    </>
  );
}

const shownIds = () => [...document.querySelectorAll('li')].map((li) => Number(li.textContent));

describe('useOwnScanFailures', () => {
  test('Show all appends the rest after the pinned page, fetched from its cursor', async () => {
    renderPinned();

    await expect.element(page.getByText('Showing 8 of 10 uploads')).toBeVisible();
    expect(shownIds()).toEqual(PINNED_IDS);

    await page.getByRole('button', { name: 'Show all' }).click();

    await vi.waitFor(() => expect(shownIds()).toEqual([...PINNED_IDS, ...REST_IDS]));
    expect(new Set(shownIds()).size).toBe(shownIds().length);
    await expect.element(page.getByText('Showing all 10 uploads')).toBeVisible();

    // The pinned page once without a cursor (the only request that counts), then the rest from
    // the pinned cursor, so the server never runs the first page and its count again.
    expect(requests.map((request) => [request.limit, request.cursor])).toEqual([
      [8, undefined],
      [50, PINNED_CURSOR],
    ]);
  });

  test('Show fewer goes back to the pinned page, and Show all again refetches nothing', async () => {
    renderPinned();
    await page.getByRole('button', { name: 'Show all' }).click();
    await vi.waitFor(() => expect(shownIds()).toEqual([...PINNED_IDS, ...REST_IDS]));

    await page.getByRole('button', { name: 'Show fewer' }).click();

    await vi.waitFor(() => expect(shownIds()).toEqual(PINNED_IDS));
    await expect.element(page.getByText('Showing 8 of 10 uploads')).toBeVisible();

    await page.getByRole('button', { name: 'Show all' }).click();
    await vi.waitFor(() => expect(shownIds()).toEqual([...PINNED_IDS, ...REST_IDS]));
    // The loaded pages stay cached across the collapse.
    expect(requests).toHaveLength(2);
  });
});
