import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup } from 'vitest-browser-react';
import { renderWithProviders } from '../../../test/geometry-setup';
import type * as FeatureFlags from '~/providers/FeatureFlagsProvider';
import type * as TrpcModule from '~/utils/trpc';
import { makeTrpcProxy } from '../../../test/trpcProxyStub';

// The profile page's own avatar heads the page and, on a phone, is its largest image. It is
// server-rendered, so loaded eagerly it starts as soon as the HTML arrives; lazily, it waits for
// layout. The sidebar head marks it priority, and the mark has to survive UserAvatar and
// UserAvatarBase to reach the picture. The picture's own handling is EdgeMedia's (tested with it).

vi.mock('~/hooks/useCurrentUser', () => ({ useCurrentUser: () => null }));
vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlags>()),
  useFeatureFlags: () => ({ canViewNsfw: false }),
}));
vi.mock('~/components/BrowsingLevel/BrowsingLevelProvider', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useViewerBrowsingLevelDebounced: () => 1,
}));
vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof TrpcModule>()),
  trpc: makeTrpcProxy({
    'user.getById': { useQuery: () => ({ data: undefined, isInitialLoading: false }) },
  }),
}));
vi.mock('~/client-utils/cf-images-utils', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useGetEdgeUrl: () => undefined,
}));
vi.mock('~/components/UserAvatar/UserAvatarProfilePicture', () => ({
  UserAvatarProfilePicture: ({ priority }: { priority?: boolean }) => (
    <div data-testid="profile-picture" data-priority={String(!!priority)} />
  ),
}));
vi.mock('~/components/UserAvatar/UserHoverCard', () => ({
  UserHoverCard: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

const { ProfileSidebarAvatar } = await import('~/components/Profile/ProfileSidebarHead');
const { UserAvatar } = await import('~/components/UserAvatar/UserAvatar');

const user = {
  id: 2,
  username: 'someone',
  image: null,
  deletedAt: null,
  cosmetics: [],
  profilePicture: { id: 10, url: 'abc', type: 'image', ingestion: 'Scanned', nsfwLevel: 1 },
} as unknown as React.ComponentProps<typeof UserAvatar>['user'];

const picture = () => document.querySelector<HTMLElement>('[data-testid="profile-picture"]');

afterEach(() => cleanup());

describe('profile avatar priority', () => {
  test("the profile page's own avatar is a priority image", async () => {
    renderWithProviders(<ProfileSidebarAvatar user={user!} avatarSize={96} size="xl" />);
    await vi.waitFor(() => expect(picture()).not.toBeNull());
    expect(picture()!.dataset.priority).toBe('true');
  });

  test('an avatar anywhere else is not', async () => {
    renderWithProviders(<UserAvatar user={user} size="xl" />);
    await vi.waitFor(() => expect(picture()).not.toBeNull());
    expect(picture()!.dataset.priority).toBe('false');
  });
});
