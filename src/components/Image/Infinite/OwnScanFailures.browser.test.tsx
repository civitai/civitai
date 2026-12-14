import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import type * as Trpc from '~/utils/trpc';
import {
  OwnScanFailuresSummary,
  useOwnScanFailures,
} from '~/components/Image/Infinite/OwnScanFailures';
import { MediaType } from '~/shared/utils/prisma/enums';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../../test/component-setup';

const PINNED_IDS = [20, 19, 18, 17, 16, 15, 14, 13];
const REST_IDS = [12, 11];
const PINNED_CURSOR = 13;

const calls = vi.hoisted(() => ({
  first: [] as { input: Record<string, unknown>; enabled?: boolean }[],
  rest: [] as { input: Record<string, unknown>; options: Record<string, unknown> }[],
}));

// The network boundary: what the server answers for the pinned page and for the rest.
vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof Trpc>()),
  trpc: (await import('../../../../test/trpcProxyStub')).makeTrpcProxy({
    'image.getOwnScanFailures': {
      useQuery: (input: Record<string, unknown>, options: { enabled?: boolean }) => {
        calls.first.push({ input, enabled: options.enabled });
        return {
          data: {
            items: [20, 19, 18, 17, 16, 15, 14, 13].map((id) => ({ id })),
            nextCursor: 13,
            count: 10,
          },
        };
      },
      useInfiniteQuery: (
        input: Record<string, unknown>,
        options: { enabled?: boolean; initialCursor?: number }
      ) => {
        calls.rest.push({ input, options });
        return {
          data: options.enabled
            ? { pages: [{ items: [12, 11].map((id) => ({ id })), nextCursor: undefined }] }
            : undefined,
          hasNextPage: false,
          isFetchingNextPage: false,
          fetchNextPage: vi.fn(),
        };
      },
    },
  }),
}));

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
    renderWithProviders(<Pinned />);

    await expect.element(page.getByText('Showing 8 of 10 uploads')).toBeVisible();
    expect(shownIds()).toEqual(PINNED_IDS);

    await page.getByRole('button', { name: 'Show all' }).click();

    await vi.waitFor(() => expect(shownIds()).toEqual([...PINNED_IDS, ...REST_IDS]));
    expect(new Set(shownIds()).size).toBe(shownIds().length);
    await expect.element(page.getByText('Showing all 10 uploads')).toBeVisible();

    const restRequests = calls.rest.filter((call) => call.options.enabled);
    expect(restRequests.length).toBeGreaterThan(0);
    // From the pinned cursor, so the server never runs the first page (and its count) again.
    expect(restRequests.every((call) => call.options.initialCursor === PINNED_CURSOR)).toBe(true);
    expect(restRequests.every((call) => call.input.cursor === undefined)).toBe(true);
    expect(calls.first.every((call) => call.input.limit === 8 && !('cursor' in call.input))).toBe(
      true
    );
  });

  test('Show fewer goes back to the pinned page', async () => {
    renderWithProviders(<Pinned />);
    await page.getByRole('button', { name: 'Show all' }).click();
    await vi.waitFor(() => expect(shownIds()).toEqual([...PINNED_IDS, ...REST_IDS]));

    await page.getByRole('button', { name: 'Show fewer' }).click();

    await vi.waitFor(() => expect(shownIds()).toEqual(PINNED_IDS));
    await expect.element(page.getByText('Showing 8 of 10 uploads')).toBeVisible();
    // The loaded pages stay cached; collapsing switches the rest query off rather than refetching.
    expect(calls.rest.at(-1)?.options.enabled).toBe(false);
  });
});
