import '@mantine/core/styles.css';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { LOADABLE_IMAGE_DATA_URI } from '../../../test/component-setup';
import { advanceBy, fakeTimeouts } from '../../../test/fakeTimeouts';
import { installTrpcWire, renderWithTrpcWire } from '../../../test/trpcWireHarness';
import { BrowsingModeOverrideCtx } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { UserHoverCard } from '~/components/UserAvatar/UserHoverCard';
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

function render(
  ui: ReactElement,
  {
    enabled = true,
    respond = () => ({ items: [match] }),
  }: { enabled?: boolean; respond?: () => unknown } = {}
) {
  wire = installTrpcWire({
    'semanticImageSearch.search': respond,
    'event.getNavBanners': () => [],
    'user.getCreator': () => {
      throw new Error('Creator unavailable');
    },
  });
  renderWithTrpcWire(
    <BrowsingModeOverrideCtx.Provider value={{ userBrowsingLevel: 1, blurLevels: 4 }}>
      {ui}
    </BrowsingModeOverrideCtx.Provider>,
    {
      viewer: { id: 7, username: 'viewer' },
      flags: { moreLikeThis: true, feedSearch: true, similarImagesHoverPreview: enabled },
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

function movePointer(from: Element | null, to: Element) {
  if (from) from.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: to }));
  else to.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
}

/** Hovers past the preview's open delay and checks no preview opened. */
async function expectNoPreviewOnHover(requests: ReturnType<typeof installTrpcWire>) {
  const target = page.getByRole('button', { name: 'More like this' });
  await expect.element(target).toBeVisible();
  fakeTimeouts({ animationFrames: true });
  movePointer(null, target.element());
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

    movePointer(null, creator.element());
    await expect.element(creatorPanel).toBeVisible();
    expect(requests.callsTo('semanticImageSearch.search')).toHaveLength(0);

    movePointer(creator.element(), target.element());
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
    expect(page.getByRole('slider').query()).toBeNull();
    expect(requests.callsTo('semanticImageSearch.search').map(({ input }) => input)).toEqual([
      { authed: true, imageId: 10, limit: 6, browsingLevel: 1 },
    ]);

    movePointer(target.element(), creator.element());
    await expect.element(creatorPanel).toBeVisible();
    await expect.element(result).not.toBeInTheDocument();
  });

  test('keeps the normal button while the preview flag is off', async () => {
    await expectNoPreviewOnHover(render(<Card />, { enabled: false }));
  });

  test('keeps the normal button on a touch-only device', async () => {
    const media = Object.getOwnPropertyDescriptor(MediaQueryList.prototype, 'matches')?.get;
    if (!media) throw new Error('Missing Chromium matchMedia support');
    vi.spyOn(MediaQueryList.prototype, 'matches', 'get').mockImplementation(function (
      this: MediaQueryList
    ) {
      return this.media.includes('pointer: fine') ? false : media.call(this);
    });
    await expectNoPreviewOnHover(render(<Card />));
  });

  test('does not offer the button on an ineligible image', async () => {
    render(
      <div data-testid="source">
        <MoreLikeThisButton image={{ id: 10, type: 'image', ingestion: 'Pending' }} withPreview />
      </div>
    );
    await expect.element(page.getByTestId('source')).toBeInTheDocument();
    expect(page.getByRole('button', { name: 'More like this' }).query()).toBeNull();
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
