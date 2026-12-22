import { describe, expect, test, vi } from 'vitest';
import { AccountProvider } from '~/components/CivitaiWrapped/AccountProvider';
import {
  FixedSessionProvider,
  SignedOutSessionProvider,
} from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
import { ProfileSidebar } from '~/components/Profile/ProfileSidebar';
import {
  ProfileSidebarPreview,
  ViewerProfileSidebarPreview,
} from '~/components/Profile/ProfileSidebarPreview';
import { withEquippedCosmetics } from '~/components/Profile/profile-sidebar-preview';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import { constants } from '~/server/common/constants';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import type { UserWithProfile } from '~/types/router';
import { box, LOADABLE_IMAGE_DATA_URI, renderAtViewport } from '../../../../test/geometry-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';

const DESKTOP = { width: 1280, height: 800 } as const;
const PREVIEW_WIDTH = 240;
const scale = PREVIEW_WIDTH / constants.profile.sidebarWidth;
const art = { url: LOADABLE_IMAGE_DATA_URI, type: 'image' as const };

// A frame reaching 37.5% past the avatar on every side, so it moves the avatar down.
const user = {
  id: 7,
  username: 'maker',
  image: null,
  profilePicture: null,
  createdAt: new Date('2024-01-01'),
  deletedAt: null,
  bannedAt: null,
  muted: false,
  memorial: null,
  rank: null,
  links: [],
  stats: null,
  showcaseHat: null,
  profile: { location: null, bio: null, badgeId: null, showcaseItems: [] },
  cosmetics: [
    // Owned, not equipped: the preview must not wear it. First, so an unfiltered list would pick it.
    {
      equippedAt: null,
      cosmetic: {
        id: 3,
        name: 'other frame',
        type: 'ProfileDecoration',
        data: { url: 'spare-decoration.png', offsets: { top: 0, right: 0, bottom: 0, left: 0 } },
      },
    },
    {
      equippedAt: new Date(),
      cosmetic: {
        id: 1,
        name: 'frame',
        type: 'ProfileDecoration',
        data: { url: 'frame.png', offsets: { top: -36, right: -36, bottom: -36, left: -36 } },
      },
    },
    {
      equippedAt: new Date(),
      cosmetic: { id: 2, name: 'art', type: 'SidebarBackground', data: art },
    },
  ],
};

async function renderBoth(sidebarColor: string | null = null, outlines?: boolean) {
  await renderAtViewport(
    <SignedOutSessionProvider>
      <ScriptedTrpcNetwork answer={(path) => (path === 'userProfile.get' ? user : undefined)}>
        <FeatureFlagsProvider flags={{ profileRedesign: true } as FeatureAccess}>
          <AccountProvider>
            <BrowserSettingsProvider>
              {/* Wide, as the page's main container is: the sidebar's phone layout keys on it. */}
              <ContainerProvider containerName="main" style={{ width: 1000 }}>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 32 }}>
                  <div data-testid="real" style={{ width: constants.profile.sidebarWidth }}>
                    <ProfileSidebar username="maker" />
                  </div>
                  <ProfileSidebarPreview
                    user={withEquippedCosmetics(user) as unknown as NonNullable<UserWithProfile>}
                    background={art}
                    sidebarColor={sidebarColor}
                    width={PREVIEW_WIDTH}
                    outlines={outlines}
                  />
                </div>
              </ContainerProvider>
            </BrowserSettingsProvider>
          </AccountProvider>
        </FeatureFlagsProvider>
      </ScriptedTrpcNetwork>
    </SignedOutSessionProvider>,
    DESKTOP
  );
  const real = () => document.querySelector<HTMLElement>('[data-testid="real"]');
  const preview = () =>
    document.querySelector<HTMLElement>('[data-testid="profile-sidebar-preview"]');
  await vi.waitFor(() => {
    expect(real()?.querySelector('img[src*="frame.png"]')).toBeTruthy();
    expect(preview()?.querySelector('img[src*="frame.png"]')).toBeTruthy();
  });
  return { real: real() as HTMLElement, preview: preview() as HTMLElement };
}

/** An element's box relative to its sidebar's top-left corner. */
function within(root: HTMLElement, selector: string) {
  const outer = box(root);
  const inner = box(root.querySelector(selector) as HTMLElement);
  return {
    left: inner.left - outer.left,
    top: inner.top - outer.top,
    width: inner.width,
    height: inner.height,
  };
}

const joinedLine = (root: HTMLElement) =>
  Array.from(root.querySelectorAll('p')).find((p) => p.textContent?.startsWith('Joined'))!;

describe('ProfileSidebarPreview', () => {
  test('draws the frame, avatar and art where ProfileSidebar does, scaled to the preview', async () => {
    const { real, preview } = await renderBoth();

    expect(box(preview).width).toBeCloseTo(PREVIEW_WIDTH, 0);
    for (const selector of ['img[src*="frame.png"]', '.mantine-Avatar-root']) {
      const actual = within(real, selector);
      const shown = within(preview, selector);
      expect(actual.top).toBeGreaterThan(0);
      expect(shown.top).toBeCloseTo(actual.top * scale, 0);
      expect(shown.left).toBeCloseTo(actual.left * scale, 0);
      expect(shown.width).toBeCloseTo(actual.width * scale, 0);
    }
    const artSelector = '[aria-hidden].pointer-events-none.overflow-hidden.absolute';
    const artBox = within(preview, artSelector);
    const realArt = within(real, artSelector);
    expect(realArt.top).toBeGreaterThan(0);
    expect(artBox.top).toBeCloseTo(realArt.top * scale, 0);
    expect(artBox.width).toBeCloseTo(PREVIEW_WIDTH, 0);
    expect(artBox.height).toBeCloseTo(constants.profile.sidebarArtHeight * scale, 0);
    // Customizers pass no `outlines`: they must not get the review stage's guide.
    expect(preview.querySelector('[data-testid="sidebar-outline-art"]')).toBeNull();
  });

  test('outlines sit on the art box and the avatar, after a frame moves both down', async () => {
    const { preview } = await renderBoth(null, true);
    const artBox = within(preview, '[aria-hidden].pointer-events-none.overflow-hidden.absolute');
    const avatar = within(preview, '.mantine-Avatar-root');
    const artOutline = within(preview, '[data-testid="sidebar-outline-art"]');
    const avatarOutline = within(preview, '[data-testid="sidebar-outline-avatar"]');
    expect(artBox.top).toBeGreaterThan(0);
    for (const side of ['top', 'left', 'width', 'height'] as const) {
      expect(artOutline[side]).toBeCloseTo(artBox[side], 0);
      expect(avatarOutline[side]).toBeCloseTo(avatar[side], 0);
    }
  });

  test('takes the sidebar colour it is given, with ink that reads on it', async () => {
    const { preview } = await renderBoth('#f8f0e3');
    const surface = preview.querySelector('.mantine-Stack-root') as HTMLElement;
    const fade = surface.firstElementChild as HTMLElement;
    expect(getComputedStyle(fade).backgroundColor).toBe('rgb(248, 240, 227)');
    // A light colour gets dark text: the Joined line's dimmed ink, not the theme's light grey.
    expect(getComputedStyle(joinedLine(preview)).color).toBe('rgb(73, 80, 87)');
  });

  test('without a colour the text keeps the theme ink', async () => {
    const { preview } = await renderBoth(null);
    expect(getComputedStyle(joinedLine(preview)).color).not.toBe('rgb(73, 80, 87)');
  });
});

/** Two viewer previews over a network that counts what it is asked. */
async function renderViewerPreviews(signedIn: boolean) {
  const asked: string[] = [];
  const answer = (path: string) => {
    asked.push(path);
    if (path === 'userProfile.get') return user;
    if (path === 'userProfile.customization')
      return { background: null, pageTheme: { sidebar: { color: '#f8f0e3' } }, stored: null };
    return undefined;
  };
  const previews = (
    <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
      <FeatureFlagsProvider flags={{ profileRedesign: true } as FeatureAccess}>
        <AccountProvider>
          <BrowserSettingsProvider>
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 32 }}>
              <ViewerProfileSidebarPreview background={art} width={PREVIEW_WIDTH} />
              <ViewerProfileSidebarPreview background={art} width={PREVIEW_WIDTH} />
            </div>
          </BrowserSettingsProvider>
        </AccountProvider>
      </FeatureFlagsProvider>
    </ScriptedTrpcNetwork>
  );
  await renderAtViewport(
    signedIn ? (
      <FixedSessionProvider user={{ id: user.id, username: user.username }}>
        {previews}
      </FixedSessionProvider>
    ) : (
      <SignedOutSessionProvider>{previews}</SignedOutSessionProvider>
    ),
    DESKTOP
  );
  const all = () =>
    Array.from(document.querySelectorAll<HTMLElement>('[data-testid="profile-sidebar-preview"]'));
  return { asked, all };
}

describe('ViewerProfileSidebarPreview', () => {
  test("draws the art on the signed-in viewer's own sidebar, fetching their profile once", async () => {
    const { asked, all } = await renderViewerPreviews(true);
    await vi.waitFor(() => {
      expect(all()).toHaveLength(2);
      for (const preview of all()) {
        expect(preview.querySelector('img[src*="frame.png"]')).toBeTruthy();
        expect(preview.querySelector('img[src*="spare-decoration.png"]')).toBeNull();
        const fade = preview.querySelector('.mantine-Stack-root')?.firstElementChild as HTMLElement;
        expect(getComputedStyle(fade).backgroundColor).toBe('rgb(248, 240, 227)');
      }
    });
    expect(asked.filter((path) => path === 'userProfile.get')).toHaveLength(1);
    expect(asked.filter((path) => path === 'userProfile.customization')).toHaveLength(1);
  });

  test('signed out, a blank avatar stands where the avatar goes, and nothing is fetched', async () => {
    const { asked, all } = await renderViewerPreviews(false);
    await vi.waitFor(() => expect(all()).toHaveLength(2));
    const preview = all()[0];
    const placeholder = within(
      preview,
      '[data-testid="profile-sidebar-preview-placeholder"] > div'
    );
    expect(placeholder.width).toBeCloseTo(constants.profile.sidebarAvatarSize * scale, 0);
    expect(placeholder.height).toBeCloseTo(placeholder.width, 0);
    // Centred, at the sidebar's plain top padding.
    expect(placeholder.left).toBeCloseTo((PREVIEW_WIDTH - placeholder.width) / 2, 0);
    expect(placeholder.top).toBeCloseTo(16 * scale, 0);
    expect(
      preview.querySelector('[aria-hidden].pointer-events-none.overflow-hidden.absolute')
    ).toBeTruthy();
    expect(asked).toEqual([]);
  });
});
