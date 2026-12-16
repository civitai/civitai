import type { ReactNode } from 'react';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import type * as Trpc from '~/utils/trpc';
import { renderWithProviders } from '../../../../test/component-setup';

// The profile cover heads the page and is usually its largest paint, so it loads at once and at
// high priority, in both the classic header and the redesign's cover fill. The real EdgeMedia
// renders the `<img>`, so this reads the attributes the browser acts on.

const state = vi.hoisted(() => ({ redesign: false }));

const COVER = {
  id: 501,
  url: 'cover-501.jpeg',
  name: 'cover',
  type: 'image',
  width: 1600,
  height: 400,
  nsfwLevel: 1,
  tags: [],
};

vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof Trpc>()),
  trpc: (await import('../../../../test/trpcProxyStub')).makeTrpcProxy({
    'userProfile.get': {
      useQuery: () => ({
        data: {
          id: 7,
          username: 'alice',
          muted: false,
          bannedAt: null,
          deletedAt: null,
          profile: { coverImage: COVER, message: null, messageAddedAt: null },
        },
      }),
    },
  }),
}));
vi.mock('~/components/Profile/useProfileRedesignLayout', () => ({
  useProfileRedesignLayout: () => ({
    isMobile: false,
    redesign: state.redesign,
    wideRedesign: state.redesign,
  }),
}));
// Pass-through: the cover's own filtering is not what this measures.
vi.mock('~/components/HiddenPreferences/useApplyHiddenPreferences', () => ({
  useApplyHiddenPreferences: ({ data }: { data?: unknown[] }) => ({ items: data ?? [] }),
}));
vi.mock('~/components/ImageGuard/ImageGuard2', () => {
  const ImageGuard2 = ({ children }: { children: (safe: boolean) => ReactNode }) => (
    <>{children(true)}</>
  );
  ImageGuard2.BlurToggle = function BlurToggle() {
    return null;
  };
  return { ImageGuard2 };
});
vi.mock('~/components/Announcements/creator-announcements.utils', () => ({
  useQueryCreatorAnnouncements: () => ({ announcements: [], isLoading: false, isError: false }),
}));
vi.mock('~/components/Announcements/CreatorAnnouncementsCarousel', () => ({
  CreatorAnnouncementsCarousel: () => null,
}));
vi.mock('~/components/Announcements/CreatorAnnouncementsEntry', () => ({
  CreatorAnnouncementsEntry: () => null,
}));
vi.mock('~/components/Profile/ProfileNavigation', () => ({ ProfileNavigation: () => null }));
vi.mock('~/components/Profile/ProfileSidebar', () => ({ ProfileSidebar: () => null }));
vi.mock('~/components/Image/ContextMenu/ImageContextMenu', () => ({
  ImageContextMenu: () => null,
}));
vi.mock('~/hooks/useCurrentUser', () => ({ useCurrentUser: () => null }));

import { ProfileHeader } from '~/components/Profile/ProfileHeader';

const coverImg = () => document.querySelector<HTMLImageElement>('img[src*="cover-501.jpeg"]');

beforeEach(() => {
  state.redesign = false;
});

describe('the profile cover', () => {
  test.each([
    ['the classic header', false],
    ["the redesign's cover fill", true],
  ])('loads at once and at high priority in %s', async (_, redesign) => {
    state.redesign = redesign;
    renderWithProviders(<ProfileHeader username="alice" />);

    await vi.waitFor(() => expect(coverImg()).not.toBeNull());
    expect(coverImg()!.getAttribute('loading')).toBe('eager');
    expect(coverImg()!.getAttribute('fetchpriority')).toBe('high');
    // The branch under test really rendered: the fill wraps the cover in its full-bleed box.
    expect(!!coverImg()!.closest('.absolute.inset-0')).toBe(redesign);
  });
});
