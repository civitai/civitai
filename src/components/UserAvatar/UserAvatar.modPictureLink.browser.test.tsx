import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup } from 'vitest-browser-react';
import { renderWithProviders } from '../../../test/geometry-setup';
import type * as FeatureFlags from '~/providers/FeatureFlagsProvider';
import type * as TrpcModule from '~/utils/trpc';
import { makeTrpcProxy } from '../../../test/trpcProxyStub';

/**
 * A moderator's click on a user's avatar opens the profile picture in image detail (to rate it),
 * on surfaces that opt in with `modPictureLink`. Everyone else, and surfaces that don't opt in,
 * keep the profile link.
 */
const mocks = vi.hoisted(() => ({
  viewerId: 2 as number | null,
  isModerator: true,
  canViewNsfw: true,
  browsingLevel: 3, // PG | PG13
}));

vi.mock('~/hooks/useCurrentUser', () => ({
  useCurrentUser: () =>
    mocks.viewerId == null ? null : { id: mocks.viewerId, isModerator: mocks.isModerator },
}));
vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlags>()),
  useFeatureFlags: () => ({ canViewNsfw: mocks.canViewNsfw }),
}));
vi.mock('~/components/BrowsingLevel/BrowsingLevelProvider', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useViewerBrowsingLevelDebounced: () => mocks.browsingLevel,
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
  UserAvatarProfilePicture: () => <div data-testid="profile-picture" />,
}));
vi.mock('~/components/UserAvatar/UserHoverCard', () => ({
  UserHoverCard: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

const { UserAvatar } = await import('~/components/UserAvatar/UserAvatar');

function renderAvatar({
  modPictureLink = true,
  profilePicture = { id: 10, url: 'abc', type: 'image', ingestion: 'Scanned', nsfwLevel: 1 },
}: {
  modPictureLink?: boolean;
  profilePicture?: object | null;
} = {}) {
  const user = {
    id: 1,
    username: 'tester',
    image: null,
    deletedAt: null,
    cosmetics: [],
    profilePicture,
  } as unknown as React.ComponentProps<typeof UserAvatar>['user'];
  return renderWithProviders(
    <UserAvatar user={user} size="lg" linkToProfile modPictureLink={modPictureLink} />
  );
}

const avatarHref = () => document.querySelector('a')?.getAttribute('href');

afterEach(() => {
  cleanup();
  mocks.viewerId = 2;
  mocks.isModerator = true;
});

describe('UserAvatar modPictureLink', () => {
  test('a moderator gets a link to the profile picture', async () => {
    renderAvatar();
    await expect.poll(avatarHref).toBe('/images/10');
  });

  test('a non-moderator keeps the profile link', async () => {
    mocks.isModerator = false;
    renderAvatar();
    await expect.poll(avatarHref).toBe('/user/tester');
  });

  test('a surface that does not opt in keeps the profile link for a moderator', async () => {
    renderAvatar({ modPictureLink: false });
    await expect.poll(avatarHref).toBe('/user/tester');
  });

  test('a user with no profile picture keeps the profile link for a moderator', async () => {
    renderAvatar({ profilePicture: null });
    await expect.poll(avatarHref).toBe('/user/tester');
  });
});
