import '@mantine/core/styles.css';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { LOADABLE_IMAGE_DATA_URI } from '../../../test/component-setup';
import { advanceBy, fakeTimeouts } from '../../../test/fakeTimeouts';
import { installTrpcWire, renderWithTrpcWire } from '../../../test/trpcWireHarness';
import { BrowsingModeOverrideCtx } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { UserHoverCard } from '~/components/UserAvatar/UserHoverCard';
import { FiltersProvider } from '~/providers/FiltersProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { MoreLikeThisButton } from './MoreLikeThisButton';
import { PREVIEW_OPEN_DELAY_MS, SimilarImagesPreview } from './SimilarImagesHoverCard';

const match = {
  id: 21,
  url: LOADABLE_IMAGE_DATA_URI,
  type: 'image',
  nsfwLevel: 1,
  width: 1,
  height: 1,
};

let wire: ReturnType<typeof installTrpcWire> | undefined;

const realMatches = Object.getOwnPropertyDescriptor(MediaQueryList.prototype, 'matches')?.get;
if (!realMatches) throw new Error('Missing Chromium matchMedia support');

/** Answers `matchMedia` as a device with or without a fine, hovering pointer. */
function pinHoverCapable(capable: boolean) {
  vi.spyOn(MediaQueryList.prototype, 'matches', 'get').mockImplementation(function (
    this: MediaQueryList
  ) {
    return this.media.includes('pointer: fine') ? capable : realMatches!.call(this);
  });
}

// Touch emulation is CDP state on the browser page, not the test file, so a file in the same shard
// that turns it on (`useMobileGenerator`, `ImageDetailCarouselHat`) can switch the hover card off here.
beforeEach(() => pinHoverCapable(true));

function render(
  ui: ReactElement,
  {
    enabled = true,
    respond = () => ({ items: [match] }),
    browsingLevel = 1,
    flags = {},
  }: {
    enabled?: boolean;
    respond?: () => unknown;
    browsingLevel?: number;
    flags?: Partial<FeatureAccess>;
  } = {}
) {
  wire = installTrpcWire({
    'semanticImageSearch.search': respond,
    'event.getNavBanners': () => [],
    'user.getCreator': () => {
      throw new Error('Creator unavailable');
    },
  });
  renderWithTrpcWire(
    <BrowsingModeOverrideCtx.Provider value={{ userBrowsingLevel: browsingLevel, blurLevels: 4 }}>
      <FiltersProvider>{ui}</FiltersProvider>
    </BrowsingModeOverrideCtx.Provider>,
    {
      viewer: { id: 7, username: 'viewer' },
      flags: { moreLikeThis: true, feedSearch: true, similarImagesHoverPreview: enabled, ...flags },
    }
  );
  return wire;
}

afterEach(() => {
  vi.useRealTimers();
  wire?.restore();
  wire = undefined;
  vi.restoreAllMocks();
});

function Card() {
  return (
    <div data-testid="card" style={{ width: 220, height: 180 }}>
      <UserHoverCard user={{ id: 12 }}>
        <button type="button">Creator</button>
      </UserHoverCard>
      <MoreLikeThisButton image={{ id: 10, type: 'image' }} withPreview />
    </div>
  );
}

/** Hovers past the preview's open delay and checks no preview opened. */
async function expectNoPreviewOnHover(requests: ReturnType<typeof installTrpcWire>) {
  const target = page.getByRole('button', { name: 'More like this' });
  await expect.element(target).toBeVisible();
  fakeTimeouts({ animationFrames: true });
  // Dispatched, not `userEvent.hover`: the real pointer can already rest here from the test
  // before, and then hovering fires nothing and this passes with the preview switched on.
  target.element().dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  await advanceBy(PREVIEW_OPEN_DELAY_MS + 250);
  expect(page.getByRole('link', { name: /^Open similar image / }).query()).toBeNull();
  expect(requests.callsTo('semanticImageSearch.search')).toHaveLength(0);
}

describe('similar images hover preview', () => {
  test('uses separate hover targets without moving the card or opening both panels', async () => {
    const matchIds = [21, 35, 28, 42, 33, 25];
    const requests = render(<Card />, {
      respond: () => ({ items: matchIds.map((id) => ({ ...match, id })) }),
    });
    const root = page.getByTestId('card');
    const creator = page.getByRole('button', { name: 'Creator' });
    const creatorPanel = page.getByText("Couldn't load this creator.");
    const target = page.getByRole('button', { name: 'More like this' });
    const result = page.getByRole('link', { name: 'Open similar image 21' });
    await expect.element(root).toBeVisible();
    const geometry = root.element().getBoundingClientRect().toJSON();
    expect(target.element().parentElement).toBe(root.element());
    expect(requests.callsTo('semanticImageSearch.search')).toHaveLength(0);

    await userEvent.hover(creator);
    await expect.element(creatorPanel).toBeVisible();
    expect(requests.callsTo('semanticImageSearch.search')).toHaveLength(0);

    await userEvent.hover(target);
    await expect.element(result).toHaveAttribute('href', '/images/21');
    await expect.element(creatorPanel).not.toBeInTheDocument();
    expect(result.element().closest('[data-testid="card"]')).toBeNull();
    expect(root.element().getBoundingClientRect().toJSON()).toEqual(geometry);
    expect(
      page
        .getByRole('link', { name: /^Open similar image / })
        .elements()
        .map((link) => link.getAttribute('href'))
    ).toEqual(matchIds.map((id) => `/images/${id}`));
    expect(requests.callsTo('semanticImageSearch.search').map(({ input }) => input)).toEqual([
      { authed: true, imageId: 10, limit: 6, browsingLevel: 1 },
    ]);

    await userEvent.hover(creator);
    await expect.element(creatorPanel).toBeVisible();
    await expect.element(result).not.toBeInTheDocument();
    await userEvent.unhover(creator);
  });

  test('keeps the normal button while the preview flag is off', async () => {
    await expectNoPreviewOnHover(render(<Card />, { enabled: false }));
  });

  test('keeps the normal button on a touch-only device', async () => {
    pinHoverCapable(false);
    await expectNoPreviewOnHover(render(<Card />));
  });

  test('searches at PG only on the green domain', async () => {
    const requests = render(<SimilarImagesPreview imageId={10} />, {
      browsingLevel: 3,
      flags: { isGreen: true },
    });
    await expect.element(page.getByRole('link', { name: /^Open similar image / })).toBeVisible();
    expect(requests.callsTo('semanticImageSearch.search')[0]?.input).toMatchObject({
      browsingLevel: 1,
    });
  });

  test('retries a failed search when asked', async () => {
    let attempts = 0;
    render(<SimilarImagesPreview imageId={10} />, {
      respond: () => {
        if (attempts++ === 0) throw new Error('Search unavailable');
        return { items: [match] };
      },
    });
    const retry = page.getByRole('button', { name: 'Try again' });
    await expect.element(retry).toBeVisible();
    (retry.element() as HTMLButtonElement).click();
    await expect.element(page.getByRole('link', { name: 'Open similar image 21' })).toBeVisible();
    expect(attempts).toBe(2);
  });

  test('shows the empty state when no images match', async () => {
    render(<SimilarImagesPreview imageId={10} />, { respond: () => ({ items: [] }) });
    await expect.element(page.getByText('No similar images found.')).toBeVisible();
  });

  test('honors the thumbnail blur setting', async () => {
    render(<SimilarImagesPreview imageId={10} />, {
      respond: () => ({ items: [{ ...match, nsfwLevel: 4 }] }),
    });
    await expect.element(page.getByText('Hidden', { exact: true })).toBeVisible();
    expect(page.getByRole('img', { name: 'Similar image' }).query()).toBeNull();
  });
});
