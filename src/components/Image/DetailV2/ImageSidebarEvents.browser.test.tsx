import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';

const IMAGE_ID = 31;
const TAG_ID = 812;
const REMIX_ID = 905;

const tag = (id: number, name: string) => ({
  id,
  name,
  type: 'Label',
  nsfwLevel: 1,
  score: 5,
  upVotes: 0,
  downVotes: 0,
  automated: true,
  needsReview: false,
  concrete: true,
  lastUpvote: null,
});
const tags = [tag(TAG_ID, 'castle'), ...Array.from({ length: 7 }, (_, i) => tag(i + 1, `tag${i}`))];

import { renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork, type ScriptedAnswer } from '../../../../test/scriptedTrpcNetwork';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { ImageGenerationData } from '~/components/Image/DetailV2/ImageGenerationData';
import { ImageSidebarEventsProvider } from '~/components/Image/DetailV2/ImageSidebarEvents';
import { ImageTagsCard } from '~/components/Image/DetailV2/ImageTagsCard';
import { IntersectionObserverProvider } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import { RemixGalleryCard } from '~/components/RemixGallery/RemixGalleryCard';
import { __trackBufferTestHooks, flushTrackEvents } from '~/components/TrackView/trackEventBuffer';
import { VotableTags } from '~/components/VotableTags/VotableTags';

const remixEntry = {
  placementId: 1,
  placerId: 9,
  pinned: false,
  resolvedAt: null,
  image: {
    id: REMIX_ID,
    url: 'remix.jpg',
    type: 'image',
    nsfwLevel: 1,
    width: 512,
    height: 512,
    user: { id: 9, username: 'remixer' },
  },
};

// Only the network is scripted; every hook and cache is the app's own.
const answer: ScriptedAnswer = (path) =>
  ({
    'image.getGenerationData': { meta: { prompt: 'a castle' }, resources: [], onSite: false },
    'tag.getVotableTags': tags,
    'placement.getRemixGalleryVisibility': {
      open: false,
      hasEntries: true,
      render: true,
      ownerId: 41,
      pendingCount: 0,
    },
    'placement.getRemixGallery': { items: [remixEntry], nextCursor: undefined },
  }[path]);

const flags = { remixGallery: true, canViewNsfw: true } as unknown as FeatureAccess;

// The network is the boundary: the real buffer posts to /api/track/batch, and the test reads what it
// posted.
const fetchMock = vi.fn<(url: string, init: { body: string }) => Promise<Response>>(
  async () => new Response(null)
);

function sent() {
  flushTrackEvents();
  return fetchMock.mock.calls.flatMap(([, init]) => JSON.parse(init.body) as unknown[]);
}

const render = (ui: React.ReactElement) =>
  renderWithProviders(
    <ScriptedTrpcNetwork answer={answer}>
      <FeatureFlagsProvider flags={flags}>{ui}</FeatureFlagsProvider>
    </ScriptedTrpcNetwork>
  );
const inSidebar = (ui: React.ReactElement) =>
  render(<ImageSidebarEventsProvider imageId={IMAGE_ID}>{ui}</ImageSidebarEventsProvider>);

const STATE_SENT = 'image-sidebar-state-sent';

const event = (data: Record<string, unknown>) => ({
  kind: 'imageSidebar',
  data: { imageId: IMAGE_ID, ...data },
});

beforeEach(() => {
  __trackBufferTestHooks.reset();
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  localStorage.removeItem('image-detail-section:generation-data');
  localStorage.removeItem('showAllTags');
  localStorage.removeItem('image-detail-section:tags');
  // Each case but the last starts as a later image view of the session: no state rows.
  sessionStorage.setItem(STATE_SENT, '1');
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('image detail sidebar interaction events', () => {
  test('Generation data sends one event per fold, reopen and Copy all', async () => {
    inSidebar(<ImageGenerationData imageId={IMAGE_ID} collapsible />);
    const header = page.getByRole('button', { name: 'Collapse Generation data' });
    await expect.element(header).toBeVisible();

    // DOM clicks: the copy control sits inside the toggle row, where the locator's actionability
    // wait never settles.
    document.querySelector<HTMLElement>('[data-activity="copy:image-meta"]')!.click();
    (header.element() as HTMLElement).click();
    await expect
      .element(page.getByRole('button', { name: 'Expand Generation data' }))
      .toBeVisible();
    (page.getByRole('button', { name: 'Expand Generation data' }).element() as HTMLElement).click();

    expect(sent()).toEqual([
      event({ card: 'generationData', action: 'copyAll' }),
      event({ card: 'generationData', action: 'close' }),
      event({ card: 'generationData', action: 'open' }),
    ]);
  });

  test('the tags chevron and a tag link send one event each', async () => {
    inSidebar(<VotableTags entityType="image" entityId={IMAGE_ID} collapsible />);
    const tagLink = page.getByRole('link', { name: 'castle' });
    await expect.element(tagLink).toBeVisible();

    (page.getByRole('button', { name: 'Show all tags' }).element() as HTMLElement).click();
    await expect.element(page.getByRole('link', { name: 'tag6' })).toBeVisible();
    (page.getByRole('button', { name: 'Show fewer tags' }).element() as HTMLElement).click();
    // A click without navigating: the link's own handler runs, the page stays.
    const link = tagLink.element() as HTMLElement;
    link.addEventListener('click', (e) => e.preventDefault(), { once: true });
    link.click();

    expect(sent()).toEqual([
      event({ card: 'tags', action: 'expandTags' }),
      event({ card: 'tags', action: 'close' }),
      event({ card: 'tags', action: 'click', targetId: TAG_ID }),
    ]);
  });

  test("the new sidebar's tags card sends one event per open and fold", async () => {
    inSidebar(<ImageTagsCard imageId={IMAGE_ID} nsfwLevel={1} />);
    await expect.element(page.getByRole('button', { name: 'Expand Tags' })).toBeVisible();
    const chevron = () =>
      page
        .getByRole('button', { name: /^(Expand|Collapse) Tags$/ })
        .element()
        .querySelector('svg:last-child')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    chevron();
    await expect.element(page.getByRole('button', { name: 'Collapse Tags' })).toBeVisible();
    chevron();
    await expect.element(page.getByRole('button', { name: 'Expand Tags' })).toBeVisible();

    expect(sent()).toEqual([
      event({ card: 'tags', action: 'open' }),
      event({ card: 'tags', action: 'close' }),
    ]);
  });

  test('the same tag link outside the sidebar sends nothing', async () => {
    render(
      <>
        <VotableTags entityType="image" entityId={IMAGE_ID} />
        <ImageSidebarEventsProvider imageId={IMAGE_ID}>
          <VotableTags entityType="image" entityId={IMAGE_ID} />
        </ImageSidebarEventsProvider>
      </>
    );
    await expect.element(page.getByRole('link', { name: 'castle' }).nth(1)).toBeVisible();
    const [outside, inside] = page
      .getByRole('link', { name: 'castle' })
      .elements() as HTMLElement[];
    for (const link of [outside, inside]) {
      link.addEventListener('click', (e) => e.preventDefault(), { once: true });
      link.click();
    }

    expect(sent()).toEqual([event({ card: 'tags', action: 'click', targetId: TAG_ID })]);
  });

  test('a remix gallery entry sends one click naming the remix', async () => {
    inSidebar(
      <BrowserSettingsProvider>
        <IntersectionObserverProvider>
          <RemixGalleryCard imageId={IMAGE_ID} />
        </IntersectionObserverProvider>
      </BrowserSettingsProvider>
    );
    await expect.element(page.getByText('Remix gallery')).toBeVisible();
    const entry = document.querySelector<HTMLElement>('.grid.grid-cols-4 > div');
    expect(entry).toBeTruthy();
    entry!.click();

    expect(sent()).toEqual([event({ card: 'remixGallery', action: 'click', targetId: REMIX_ID })]);
  });

  test("a session's first image view reports the folds the reader starts from, once", async () => {
    sessionStorage.removeItem(STATE_SENT);
    localStorage.setItem('image-detail-section:generation-data', 'false');
    localStorage.setItem('showAllTags', 'true');

    // A second image view remounts the provider (a new key), as navigating to the next image does.
    const tree = (view: string) => (
      <ScriptedTrpcNetwork answer={answer}>
        <FeatureFlagsProvider flags={flags}>
          <ImageSidebarEventsProvider key={view} imageId={IMAGE_ID}>
            <span>{view}</span>
          </ImageSidebarEventsProvider>
        </FeatureFlagsProvider>
      </ScriptedTrpcNetwork>
    );
    const screen = await renderWithProviders(tree('first'));
    await expect.element(page.getByText('first')).toBeVisible();
    await screen.rerender(tree('second'));
    await expect.element(page.getByText('second')).toBeVisible();

    expect(sent()).toEqual([
      event({ card: 'generationData', action: 'initialClosed' }),
      event({ card: 'tags', action: 'initialOpen' }),
    ]);
  });

  test("in the new sidebar, the folds reported are How it was made's and the tags card's", async () => {
    sessionStorage.removeItem(STATE_SENT);
    localStorage.removeItem('image-detail-section:generation-data');
    localStorage.setItem('image-detail-section:how-made', 'false');
    localStorage.setItem('image-detail-section:tags', 'true');

    render(
      <ImageSidebarEventsProvider imageId={IMAGE_ID} howMade>
        <span>first</span>
      </ImageSidebarEventsProvider>
    );
    await expect.element(page.getByText('first')).toBeVisible();

    expect(sent()).toEqual([
      event({ card: 'howMade', action: 'initialClosed' }),
      event({ card: 'tags', action: 'initialOpen' }),
    ]);
    localStorage.removeItem('image-detail-section:how-made');
    localStorage.removeItem('image-detail-section:tags');
  });
});
