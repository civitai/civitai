import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import {
  OwnScanFailuresSummary,
  ScanFailedBadge,
  useOwnScanFailures,
} from '~/components/Image/Infinite/OwnScanFailures';
import type { ScanFailureReason } from '~/server/common/image-visibility';
import { MediaType } from '~/shared/utils/prisma/enums';
import { trpc } from '~/utils/trpc';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork, scriptedError } from '../../../../test/scriptedTrpcNetwork';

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

describe('the Scan failed chip', () => {
  const OWNER = { id: 1 };
  let calls: [string, unknown][] = [];
  beforeEach(() => {
    calls = [];
  });

  const failedAnswer =
    (scanReason: ScanFailureReason, rescanAnswer: unknown = null) =>
    (path: string, input: unknown) => {
      calls.push([path, input]);
      if (path === 'image.getOwnScanFailures')
        return {
          items: [{ id: 40, ingestion: 'Error', postId: 55, scanReason, user: OWNER }],
          nextCursor: undefined,
          count: 1,
        };
      if (path === 'image.getInfinite')
        return {
          items: [{ id: 40, ingestion: 'Error', postId: 55, scanReason, user: OWNER }],
          nextCursor: undefined,
        };
      if (path === 'image.rescanOwnScanFailure') return rescanAnswer;
      return undefined;
    };

  function FailedCards() {
    const { images } = useOwnScanFailures({ type: MediaType.image, enabled: true });
    return (
      <ul>
        {images.map((image) => (
          <li key={image.id} data-ingestion={image.ingestion} className="relative size-64">
            <ScanFailedBadge image={image} />
          </li>
        ))}
      </ul>
    );
  }

  // The same upload on a feed card, which reads the feed's own cache.
  function FeedCards() {
    const { data } = trpc.image.getInfinite.useInfiniteQuery(
      {},
      { getNextPageParam: (page) => page.nextCursor }
    );
    return (
      <ul>
        {data?.pages
          .flatMap((page) => page.items)
          .map((image) => (
            <li key={image.id} data-ingestion={image.ingestion} className="relative size-64">
              <ScanFailedBadge image={image} />
            </li>
          ))}
      </ul>
    );
  }

  const renderFailed = (
    scanReason: ScanFailureReason,
    Cards = FailedCards,
    rescanAnswer?: unknown
  ) =>
    renderWithProviders(
      <ScriptedTrpcNetwork answer={failedAnswer(scanReason, rescanAnswer)} staleTime={Infinity}>
        <Cards />
      </ScriptedTrpcNetwork>
    );

  test('explains an unreadable file, warns the same file fails again, and offers both ways out', async () => {
    renderFailed('unreadable');

    await page.getByRole('button', { name: 'Scan failed' }).click();

    await expect.element(page.getByText("We couldn't read this file")).toBeVisible();
    await expect
      .element(
        page.getByText('Uploading the same file again will fail the same way.', { exact: false })
      )
      .toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Rescan' })).toBeVisible();
    await expect
      .element(page.getByRole('link', { name: 'Open post' }))
      .toHaveAttribute('href', '/posts/55/edit');
  });

  test('offers no rescan for a video that stalled twice, only the post', async () => {
    renderFailed('stalled');

    await page.getByRole('button', { name: 'Scan failed' }).click();

    await expect.element(page.getByText("Our scanner couldn't finish this video")).toBeVisible();
    await expect.element(page.getByRole('link', { name: 'Open post' })).toBeVisible();
    expect(page.getByRole('button', { name: 'Rescan' }).elements()).toHaveLength(0);
  });

  test('blames a temporary failure on the scanner, with no re-upload warning', async () => {
    renderFailed('temporary');

    await page.getByRole('button', { name: 'Scan failed' }).click();

    await expect.element(page.getByText('Our scanner had a temporary problem')).toBeVisible();
    expect(document.body.textContent).not.toContain('Uploading the same file again');
  });

  test.each([
    ['pinned list', FailedCards],
    ['feed', FeedCards],
  ])('Rescan from the %s sends that upload and shows it as analyzing', async (_, Cards) => {
    renderFailed('temporary', Cards);
    await page.getByRole('button', { name: 'Scan failed' }).click();

    await page.getByRole('button', { name: 'Rescan' }).click();

    await vi.waitFor(() =>
      expect(calls).toContainEqual(['image.rescanOwnScanFailure', { id: 40 }])
    );
    await vi.waitFor(() => expect(document.querySelector('li')?.dataset.ingestion).toBe('Pending'));
  });

  test('says in the popover why a rescan was refused, and stops offering it', async () => {
    const message = "This upload can't be rescanned. Open its post to delete it.";
    renderFailed('unreadable', FailedCards, scriptedError('BAD_REQUEST', message));
    await page.getByRole('button', { name: 'Scan failed' }).click();

    await page.getByRole('button', { name: 'Rescan' }).click();

    await expect.element(page.getByRole('alert').getByText(message)).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Rescan' })).toBeDisabled();
    expect(document.querySelector('li')?.dataset.ingestion).toBe('Error');
  });
});
