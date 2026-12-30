import { describe, expect, test, vi, beforeEach } from 'vitest';
import { page } from 'vitest/browser';
import { cleanup } from 'vitest-browser-react';
import { renderWithProviders } from '../../../test/component-setup';
import type * as AppProvider from '~/providers/AppProvider';
import type * as CreatorUtils from '~/components/Announcements/creator-announcements.utils';
import type * as CurrentUser from '~/hooks/useCurrentUser';
import type * as IsClientProvider from '~/providers/IsClientProvider';
import type * as FeatureFlagsProvider from '~/providers/FeatureFlagsProvider';
import type * as BrowserSettingsProvider from '~/providers/BrowserSettingsProvider';
import type * as BrowsingLevelProvider from '~/components/BrowsingLevel/BrowsingLevelProvider';
import type * as Trpc from '~/utils/trpc';
import type * as ReportTrigger from '~/components/Dialog/triggers/report';
import {
  clearDismissedCreatorAnnouncements,
  markCreatorAnnouncementsRead,
  CREATOR_ANNOUNCEMENTS_DISMISSED_KEY,
} from '~/components/Announcements/creator-announcement-dismissals';

/**
 * The chips decide which SOURCE renders, and both are on by default. The failure this
 * pins is a chip that filters nothing: with `creators` off, a followed creator's
 * announcement must be absent from the panel, not merely styled differently.
 */

const mocks = vi.hoisted(() => ({
  civitai: [] as any[],
  creators: [] as any[],
  featureEnabled: true,
  settings: [] as { type: string }[],
  openReportModal: vi.fn(),
}));

vi.mock('~/providers/AppProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof AppProvider>()),
  useAppContext: () => ({}),
}));

vi.mock('~/components/Announcements/creator-announcements.utils', async (importOriginal) => ({
  ...(await importOriginal<typeof CreatorUtils>()),
  useCreatorAnnouncementsFeature: () => mocks.featureEnabled,
  useQueryFollowedAnnouncements: (enabled = true) => ({
    announcements: enabled && mocks.featureEnabled ? mocks.creators : [],
    isLoading: false,
  }),
  useMutedCreators: () => [],
  useDeleteCreatorAnnouncement: () => ({ deleteAnnouncement: vi.fn(), isLoading: false }),
  // `useToggleAnnouncementMute` calls `trpc.useUtils()`, which the stub below doesn't cover.
  useToggleAnnouncementMute: () => ({ toggle: vi.fn(), isLoading: false }),
}));

// The panel's leaves read providers `renderWithProviders` does not mount: `useCurrentUser`
// (delete control) and `useIsClient` (CustomMarkdown, DaysFromNow). Both throw on a missing
// context, which empties the tree and turns every assertion into a timeout.
vi.mock('~/hooks/useCurrentUser', async (importOriginal) => ({
  ...(await importOriginal<typeof CurrentUser>()),
  useCurrentUser: () => ({ id: 1, isModerator: false }),
}));

vi.mock('~/providers/IsClientProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof IsClientProvider>()),
  useIsClient: () => true,
}));

// The byline's avatar reads three more providers this scaffold does not mount.
vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsProvider>()),
  useFeatureFlags: () => ({ canViewNsfw: false, creatorAnnouncements: true }),
}));

vi.mock('~/providers/BrowserSettingsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof BrowserSettingsProvider>()),
  useBrowsingSettings: () => false,
}));

vi.mock('~/components/BrowsingLevel/BrowsingLevelProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof BrowsingLevelProvider>()),
  useViewerBrowsingLevelDebounced: () => 1,
}));

// A STUB tRPC client, not a narrowed real one. `trpc` is a tRPC flat Proxy, and spreading a
// Proxy reads ownKeys — which is empty — so `{...actual.trpc}` yields `{}`. Anything not
// named here is absent by construction; the Proxy below turns that into a named error
// instead of `Cannot read properties of undefined` inside a render, which empties the tree
// and makes every assertion in the file time out with nothing pointing at tRPC.
//
// `UserAvatar` calls `trpc.user.getById.useQuery` even when handed a complete user (the
// query is disabled, the hook still runs), and this scaffold mounts no tRPC provider.
vi.mock('~/utils/trpc', async (importOriginal) => {
  const actual = await importOriginal<typeof Trpc>();
  const stubbed: Record<string, unknown> = {
    user: {
      getById: { useQuery: () => ({ data: undefined, isInitialLoading: false }) },
      getNotificationSettings: { useQuery: () => ({ data: mocks.settings, isLoading: false }) },
    },
    announcement: {
      getAnnouncements: { useQuery: () => ({ data: mocks.civitai, isLoading: false }) },
      getDismissedAnnouncements: { useQuery: () => ({ data: undefined }) },
    },
    // `CreatorAnnouncement` records analytics through `useTrackEvent`, which mounts the
    // trackShare mutation whether or not a share ever happens. Absent here the Proxy below
    // throws during render and every assertion in the file reads an empty body.
    track: { trackShare: { useMutation: () => ({ mutateAsync: async () => undefined }) } },
  };
  return {
    ...actual,
    trpc: new Proxy(stubbed, {
      get(target, prop: string) {
        if (Object.hasOwn(target, prop)) return target[prop];
        throw new Error(`Unmocked tRPC router in a component test: trpc.${String(prop)}`);
      },
    }),
  };
});

vi.mock('~/components/Dialog/triggers/report', async (importOriginal) => ({
  ...(await importOriginal<typeof ReportTrigger>()),
  openReportModal: mocks.openReportModal,
}));

const civitaiAnnouncement = {
  id: 1,
  title: 'Civitai says hello',
  content: 'platform news',
  color: 'blue',
  emoji: null,
  metadata: {},
  startsAt: new Date(),
  endsAt: null,
  dismissed: false,
  createdAt: new Date(),
};

const creatorAnnouncement = {
  id: 2,
  title: 'Creator says hello',
  content: 'new lora dropping',
  color: 'blue',
  emoji: null,
  metadata: {},
  startsAt: new Date(),
  endsAt: null,
  createdAt: new Date(),
  userId: 99,
  nsfwLevel: 1,
  cover: null,
  user: {
    id: 99,
    username: 'someone',
    image: null,
    deletedAt: null,
    cosmetics: [],
    profilePicture: null,
  },
};

async function renderPanel(sources: Array<'civitai' | 'creators'>, onNavigate?: () => void) {
  const { AnnouncementsPanel } = await import('~/components/Announcements/AnnouncementsPanel');
  renderWithProviders(<AnnouncementsPanel sources={sources} onNavigate={onNavigate} />);
}

/** Presses a link without letting the test frame navigate, which would end the run. */
async function withClickSwallowed(act: () => unknown) {
  const swallow = (e: Event) => e.preventDefault();
  document.addEventListener('click', swallow);
  try {
    await act();
  } finally {
    document.removeEventListener('click', swallow);
  }
}

describe('AnnouncementsPanel', () => {
  beforeEach(() => {
    mocks.civitai = [civitaiAnnouncement];
    mocks.creators = [creatorAnnouncement];
    mocks.featureEnabled = true;
    mocks.settings = [];
    // The dismissal store is module-scope and reads localStorage ONCE, at import. In browser
    // mode the module is not re-evaluated between tests — `vi.resetModules()` does not do it,
    // measured: moving the dismissal test to run first made four later tests fail on a leaked
    // dismissal. Reset through the store's state rather than by pruning against an empty live
    // set: that is the behaviour the panel deliberately guards against, so a reset built on it
    // would no-op the day anyone moves that guard down into the store.
    clearDismissedCreatorAnnouncements();
    window.localStorage.removeItem(CREATOR_ANNOUNCEMENTS_DISMISSED_KEY);
  });

  test('both chips on renders both sources', async () => {
    await renderPanel(['civitai', 'creators']);

    await expect.element(page.getByText('Civitai says hello')).toBeInTheDocument();
    await expect.element(page.getByText('Creator says hello')).toBeInTheDocument();
  });

  // The notifications drawer floats over the page, so a button that takes the viewer elsewhere
  // has to hand control back to it. Both sources render through different components; each must
  // carry the callback, so each is pressed.
  test('a button that navigates inside the site reports it, for either source', async () => {
    mocks.civitai = [
      {
        ...civitaiAnnouncement,
        metadata: { actions: [{ link: '/articles/1', linkText: 'Read it' }] },
      },
    ];
    mocks.creators = [
      {
        ...creatorAnnouncement,
        metadata: { actions: [{ link: '/models/2', linkText: 'See it' }] },
      },
    ];
    const onNavigate = vi.fn();
    await renderPanel(['civitai', 'creators'], onNavigate);

    for (const [i, name] of ['Read it', 'See it'].entries()) {
      await withClickSwallowed(() => page.getByRole('link', { name }).click());
      expect(onNavigate).toHaveBeenCalledTimes(i + 1);
    }
  });

  test('"Site announcements" switched off removes platform announcements and keeps creator ones', async () => {
    mocks.settings = [{ type: 'site-announcement' }];
    await renderPanel(['civitai', 'creators']);

    await expect.element(page.getByText('Creator says hello')).toBeInTheDocument();
    expect(page.getByText('Civitai says hello').elements()).toHaveLength(0);
  });

  test('"Site announcements" switched off leaves the homepage carousel as it was', async () => {
    mocks.settings = [{ type: 'site-announcement' }];
    const { default: AnnouncementsCarousel } = await import(
      '~/components/Announcements/AnnouncementsCarousel'
    );
    renderWithProviders(<AnnouncementsCarousel type="site" />);

    await expect.element(page.getByText('Civitai says hello')).toBeInTheDocument();
  });

  test('creators chip off removes creator announcements from the panel', async () => {
    await renderPanel(['civitai']);

    await expect.element(page.getByText('Civitai says hello')).toBeInTheDocument();
    expect(page.getByText('Creator says hello').elements()).toHaveLength(0);
  });

  test('civitai chip off removes platform announcements from the panel', async () => {
    await renderPanel(['creators']);

    await expect.element(page.getByText('Creator says hello')).toBeInTheDocument();
    expect(page.getByText('Civitai says hello').elements()).toHaveLength(0);
  });

  test('flag off hides creator announcements even with the chip on', async () => {
    mocks.featureEnabled = false;
    await renderPanel(['civitai', 'creators']);

    await expect.element(page.getByText('Civitai says hello')).toBeInTheDocument();
    expect(page.getByText('Creator says hello').elements()).toHaveLength(0);
  });

  test('no announcements from either source shows the empty state', async () => {
    mocks.civitai = [];
    mocks.creators = [];
    await renderPanel(['civitai', 'creators']);

    await expect.element(page.getByText('All caught up! Nothing to see here')).toBeInTheDocument();
  });

  test('a creator announcement in the panel names its author and is marked as a creator post', async () => {
    await renderPanel(['civitai', 'creators']);

    await expect.element(page.getByText('someone')).toBeInTheDocument();

    // The href exactly, not a role-name match: a name matches as a SUBSTRING, so that
    // assertion passes against a link pointing anywhere.
    const hrefs = page
      .getByRole('link')
      .elements()
      .map((el) => el.getAttribute('href'));
    expect(hrefs).toContain('/user/someone');
  });

  // BOTH sources render, and the assertion is scoped to the Civitai card's own subtree.
  // Rendering only `['civitai']` would pass with the whole feature deleted — the creator
  // card simply would not be on screen — which is a different fact than the one under test.
  test('a civitai announcement carries no creator byline while a creator one does', async () => {
    await renderPanel(['civitai', 'creators']);
    await expect.element(page.getByText('Civitai says hello')).toBeInTheDocument();

    const civitaiCard = page.getByText('Civitai says hello').element().closest('.rounded-md');
    const creatorCard = page.getByText('Creator says hello').element().closest('.rounded-md');
    if (!civitaiCard || !creatorCard) throw new Error('both cards should have rendered');

    expect(civitaiCard.querySelector('a[href="/user/someone"]')).toBeNull();
    expect(civitaiCard.classList.contains('flex-col')).toBe(false);
    // The positive half, in the same list: whatever distinguishes them has to be present on
    // one card and absent on the other, or "absent here" means nothing.
    expect(creatorCard.querySelector('a[href="/user/someone"]')).not.toBeNull();
    expect(creatorCard.classList.contains('flex-col')).toBe(true);
  });

  test('dismissing a creator announcement removes it and leaves the civitai one', async () => {
    await renderPanel(['civitai', 'creators']);
    await expect.element(page.getByText('Creator says hello')).toBeInTheDocument();

    await page.getByRole('button', { name: 'Dismiss creator announcement' }).click();

    await expect.element(page.getByText('Creator says hello')).not.toBeInTheDocument();
    // The control: dismissal is targeted, not a panel-wide clear.
    await expect.element(page.getByText('Civitai says hello')).toBeInTheDocument();
  });

  test('a creator announcement marked as read stays in the panel', async () => {
    markCreatorAnnouncementsRead([creatorAnnouncement.id]);
    await renderPanel(['civitai', 'creators']);
    await expect.element(page.getByText('Creator says hello')).toBeInTheDocument();
  });

  // The prune's whole contract is the early return on an empty live set: `pruneDismissals`
  // cannot tell "nothing is live" from "nothing has loaded", so pruning against an empty
  // load would drop every dismissal the user has made. Deleting THAT GUARD makes this test
  // fail — the card comes back. Deleting the effect does not; the test below is the one that
  // covers the effect, and the two are separate arms on purpose.
  test('a load with no creator announcements does not resurrect a dismissal', async () => {
    await renderPanel(['civitai', 'creators']);
    await page.getByRole('button', { name: 'Dismiss creator announcement' }).click();
    await expect.element(page.getByText('Creator says hello')).not.toBeInTheDocument();

    cleanup();
    mocks.creators = [];
    await renderPanel(['civitai', 'creators']);
    await expect.element(page.getByText('Civitai says hello')).toBeInTheDocument();

    cleanup();
    mocks.creators = [creatorAnnouncement];
    await renderPanel(['civitai', 'creators']);
    await expect.element(page.getByText('Civitai says hello')).toBeInTheDocument();
    expect(page.getByText('Creator says hello').elements()).toHaveLength(0);
  });

  // The other arm: the effect has to actually run, or dismissals accumulate forever in a
  // store that is never swept. A load that no longer carries a dismissed id must drop it,
  // so the id coming back later is visible again rather than dismissed by a stale entry.
  test('an id that leaves the feed is pruned, so it is visible again if it returns', async () => {
    await renderPanel(['civitai', 'creators']);
    await page.getByRole('button', { name: 'Dismiss creator announcement' }).click();
    await expect.element(page.getByText('Creator says hello')).not.toBeInTheDocument();

    cleanup();
    mocks.creators = [{ ...creatorAnnouncement, id: 7, title: 'Someone else' }];
    await renderPanel(['civitai', 'creators']);
    await expect.element(page.getByText('Someone else')).toBeInTheDocument();

    cleanup();
    mocks.creators = [creatorAnnouncement];
    await renderPanel(['civitai', 'creators']);
    await expect.element(page.getByText('Creator says hello')).toBeInTheDocument();
  });

  test('a read mark is dropped once its announcement leaves the feed', async () => {
    const stored = () => window.localStorage.getItem(CREATOR_ANNOUNCEMENTS_DISMISSED_KEY);
    const goneId = 98765;
    markCreatorAnnouncementsRead([goneId, creatorAnnouncement.id]);
    expect(stored()).toContain(String(goneId));

    await renderPanel(['civitai', 'creators']);
    await expect.poll(stored).not.toContain(String(goneId));
    expect(JSON.parse(stored() ?? '{}').read).toEqual([creatorAnnouncement.id]);
  });

  test("the kebab offers Report on someone else's announcement", async () => {
    // `ReportMenuItem` wraps in `LoginRedirect`, which gates on `window.isAuthed` — set by
    // `CivitaiSessionProvider` post-hydration in production — rather than on `useCurrentUser()`,
    // so the mocked user above is not enough on its own to reach `onReport`.
    window.isAuthed = true;
    try {
      await renderPanel(['creators']);

      await page.getByRole('button', { name: 'Announcement options' }).click();
      const report = page.getByRole('menuitem', { name: 'Report announcement' });
      await expect.element(report).toBeVisible();

      await report.click();
      expect(mocks.openReportModal).toHaveBeenCalledWith({
        entityType: 'announcement',
        entityId: 2,
      });
    } finally {
      window.isAuthed = undefined;
    }
  });

  test('the kebab does not offer Report on your own announcement', async () => {
    mocks.creators = [
      { ...creatorAnnouncement, userId: 1, user: { ...creatorAnnouncement.user, id: 1 } },
    ];
    await renderPanel(['creators']);

    await page.getByRole('button', { name: 'Announcement options' }).click();
    // The menu is open — assert on a sibling that IS there, so this cannot pass by the
    // dropdown simply never having rendered.
    await expect.element(page.getByRole('menuitem', { name: /Delete announcement/ })).toBeVisible();
    await expect
      .element(page.getByRole('menuitem', { name: 'Report announcement' }))
      .not.toBeInTheDocument();
  });
});
