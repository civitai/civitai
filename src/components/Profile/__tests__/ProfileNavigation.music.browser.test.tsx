import { useRouter } from 'next/router';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import type * as FeatureFlagsMod from '~/providers/FeatureFlagsProvider';
import type * as Trpc from '~/utils/trpc';
import type * as UserSettingsHooks from '~/components/UserSettings/hooks';
import { renderWithProviders } from '../../../../test/component-setup';

const state = vi.hoisted(() => ({ features: {} as Record<string, boolean> }));

vi.mock('~/providers/FeatureFlagsProvider', async (orig) => ({
  ...(await orig<typeof FeatureFlagsMod>()),
  useFeatureFlags: () => state.features,
}));
vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof Trpc>()),
  trpc: (await import('../../../../test/trpcProxyStub')).makeTrpcProxy({
    'userProfile.overview': {
      useQuery: () => ({
        data: { imageCount: 3, videoCount: 1, audioCount: 34 },
        isInitialLoading: false,
        isRefetching: false,
      }),
    },
    // Enough for the header's phone branch to render the real inline sidebar.
    'userProfile.get': {
      useQuery: () => ({
        data: {
          id: 7,
          username: 'alice',
          image: null,
          profilePicture: null,
          deletedAt: null,
          bannedAt: null,
          muted: false,
          memorial: null,
          rank: null,
          cosmetics: [],
          links: [],
          stats: null,
          profile: { location: null, bio: null, badgeId: null, showcaseItems: [] },
        },
      }),
    },
  }),
}));
vi.mock('~/hooks/useCurrentUser', () => ({ useCurrentUser: () => null }));
vi.mock('~/components/UserSettings/hooks', async (orig) => ({
  ...(await orig<typeof UserSettingsHooks>()),
  useCurrentUserSettings: () => ({}),
}));

import { AccountProvider } from '~/components/CivitaiWrapped/AccountProvider';
import {
  ContainerProvider,
  useContainerProviderStore,
} from '~/components/ContainerProvider/ContainerProvider';
import { HiddenPreferencesProvider } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import { ProfileHeader } from '~/components/Profile/ProfileHeader';
import { ProfileNavigation, SubnavProfileNavigation } from '~/components/Profile/ProfileNavigation';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';

const musicTab = () => page.getByRole('link', { name: /music/i });

beforeEach(() => {
  useRouter().pathname = '/user/[username]';
});

describe('the profile music tab', () => {
  test("shows with the music flag on, linking to the tab with the creator's song count", async () => {
    state.features = { music: true };
    renderWithProviders(<ProfileNavigation username="alice" />);

    await expect.element(musicTab()).toHaveAttribute('href', '/user/alice/music');
    await expect.element(musicTab()).toHaveTextContent('34');
  });

  test('is absent with the music flag off', async () => {
    state.features = {};
    renderWithProviders(<ProfileNavigation username="alice" />);

    await expect.element(page.getByRole('link', { name: /videos/i })).toBeInTheDocument();
    expect(musicTab().query()).toBeNull();
  });
});

describe('the profile tabs in the site sub-navigation', () => {
  const renderAt = (width: number, withHeader = false) =>
    renderWithProviders(
      <div style={{ width }}>
        <ContainerProvider containerName={`profile-subnav-${width}`}>
          <SubnavProfileNavigation username="alice" />
          {withHeader && (
            <AccountProvider>
              <BrowserSettingsProvider>
                <HiddenPreferencesProvider>
                  <ProfileHeader username="alice" />
                </HiddenPreferencesProvider>
              </BrowserSettingsProvider>
            </AccountProvider>
          )}
        </ContainerProvider>
      </div>
    );
  const imagesTab = () => page.getByRole('link', { name: /images/i });
  // Unmeasured, the container reads as not-a-phone; wait for the real width before asserting.
  const measured = (width: number) =>
    expect
      .poll(() => useContainerProviderStore.getState()[`profile-subnav-${width}`]?.inlineSize)
      .toBe(width);

  test('stay there on a phone with the redesign on, so they sit above the inline sidebar', async () => {
    state.features = { profileRedesign: true };
    renderAt(390);

    await measured(390);
    await expect.element(imagesTab()).toBeInTheDocument();
  });

  test('leave it on wider screens with the redesign on (the header renders them)', async () => {
    state.features = { profileRedesign: true };
    renderAt(1024);

    await measured(1024);
    expect(imagesTab().query()).toBeNull();
  });

  test.each([390, 1024])(
    'render exactly once with the profile header beside them at %ipx',
    async (width) => {
      state.features = { profileRedesign: true };
      renderAt(width, true);

      await measured(width);
      // Before the phone re-render lands the wide header draws the tabs, which is also exactly one;
      // only the phone header renders an inline sidebar.
      if (width === 390)
        await expect
          .poll(() =>
            document.querySelector('[data-profile-redesign-header] [data-profile-sidebar]')
          )
          .not.toBeNull();
      expect(imagesTab().all()).toHaveLength(1);
    }
  );

  test.each([390, 1024])('render exactly once with the redesign off at %ipx', async (width) => {
    state.features = {};
    renderAt(width, true);

    await measured(width);
    await expect.element(imagesTab()).toBeInTheDocument();
    expect(imagesTab().all()).toHaveLength(1);
  });
});
