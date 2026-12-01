import { useRouter } from 'next/router';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import type * as FeatureFlagsMod from '~/providers/FeatureFlagsProvider';
import type * as Trpc from '~/utils/trpc';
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
    'userProfile.get': { useQuery: () => ({ data: { id: 7, username: 'alice' } }) },
  }),
}));
vi.mock('~/hooks/useCurrentUser', () => ({ useCurrentUser: () => null }));
vi.mock('~/components/UserSettings/hooks', () => ({ useCurrentUserSettings: () => ({}) }));
vi.mock('~/components/CreatorJourney/useProfileAchievements', () => ({
  useProfileAchievements: () => ({ count: 0 }),
}));

import {
  ContainerProvider,
  useContainerProviderStore,
} from '~/components/ContainerProvider/ContainerProvider';
import { ProfileNavigation, SubnavProfileNavigation } from '~/components/Profile/ProfileNavigation';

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
  const renderAt = (width: number) =>
    renderWithProviders(
      <div style={{ width }}>
        <ContainerProvider containerName={`profile-subnav-${width}`}>
          <SubnavProfileNavigation username="alice" />
        </ContainerProvider>
      </div>
    );
  const imagesTab = () => page.getByRole('link', { name: /images/i });

  test('stay there on a phone with the redesign on, so they sit above the inline sidebar', async () => {
    state.features = { profileRedesign: true };
    renderAt(390);

    await expect.element(imagesTab()).toBeInTheDocument();
  });

  test('leave it on wider screens with the redesign on (the header renders them)', async () => {
    state.features = { profileRedesign: true };
    renderAt(1024);

    // Unmeasured, the container reads as not-a-phone too; wait for the real width first.
    await expect
      .poll(() => useContainerProviderStore.getState()['profile-subnav-1024']?.inlineSize)
      .toBe(1024);
    expect(imagesTab().query()).toBeNull();
  });
});
