import * as React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { AccountProvider } from '~/components/CivitaiWrapped/AccountProvider';
import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
import type { AvatarShowcaseHat } from '~/components/Cosmetics/EventDecoration/AvatarHat';
import { avatarHatOverhang } from '~/components/Cosmetics/EventDecoration/AvatarHat';
import { getAvatarHatLayout } from '~/components/Cosmetics/EventDecoration/event-decoration-placement';
import { ProfileSidebar } from '~/components/Profile/ProfileSidebar';
import { BrowserSettingsProvider, useBrowsingSettings } from '~/providers/BrowserSettingsProvider';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import { constants } from '~/server/common/constants';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';

/**
 * A worn showcase hat pads the sidebar's top so the hat fits. Turning event cosmetics off (or moving
 * to a profile whose data has not arrived) dropped that inline `padding-top` beside the `p="md"`
 * shorthand, which leaves padding-top at 0 in the browser, so the avatar was clipped at the top.
 */

const user = {
  id: 7,
  username: 'maker',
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
  showcaseHat: {
    url: 'hat.png',
    until: new Date(Date.now() + 86_400_000).toISOString(),
  },
};

// Paladin Dawn Frame's fit: 37.5% of the avatar on every side, so 63.75px above a 170px avatar.
const framed = {
  ...user,
  showcaseHat: null,
  cosmetics: [
    {
      equippedAt: new Date(),
      cosmetic: {
        id: 1,
        name: 'frame',
        type: 'ProfileDecoration',
        data: { url: 'frame.png', offsets: { top: -36, right: -36, bottom: -36, left: -36 } },
      },
    },
  ],
};

// A sidebar background, worn: the art the redesigned sidebar draws across its top.
const withSidebarArt = {
  ...user,
  showcaseHat: null,
  cosmetics: [
    {
      equippedAt: new Date(),
      cosmetic: {
        id: 2,
        name: 'sidebar art',
        type: 'SidebarBackground',
        data: { url: 'sidebar-art.png', type: 'image' },
      },
    },
  ],
};

let profile: Omit<typeof user, 'showcaseHat' | 'cosmetics'> & {
  showcaseHat: AvatarShowcaseHat | null;
  cosmetics: unknown[];
} = user;
const answer = (path: string) => (path === 'userProfile.get' ? profile : undefined);

let setShown: ((shown: boolean) => void) | undefined;
function Setter() {
  const setState = useBrowsingSettings((x) => x.setState);
  setShown = (shown) => setState({ showEventCosmetics: shown });
  return null;
}

async function renderSidebar(
  profileRedesign = true,
  width = 1000,
  flags: Partial<FeatureAccess> = {}
) {
  return renderWithProviders(
    <ScriptedTrpcNetwork answer={answer}>
      <FeatureFlagsProvider flags={{ profileRedesign, ...flags } as FeatureAccess}>
        <AccountProvider>
          <BrowserSettingsProvider>
            <Setter />
            <ContainerProvider containerName="main" style={{ width }}>
              <ProfileSidebar username="maker" />
            </ContainerProvider>
          </BrowserSettingsProvider>
        </AccountProvider>
      </FeatureFlagsProvider>
    </ScriptedTrpcNetwork>
  );
}

async function wornHat(view: Awaited<ReturnType<typeof renderSidebar>>) {
  const hat = () => view.container.querySelector<HTMLElement>('[data-showcase-hat]');
  React.act(() => setShown?.(true));
  await vi.waitFor(() => expect(hat()).toBeTruthy());
  return hat() as HTMLElement;
}

describe('ProfileSidebar showcase-hat and frame room', () => {
  afterEach(() => {
    document.documentElement.style.removeProperty('--mantine-spacing-md');
    profile = user;
  });

  test('turning event cosmetics off keeps the no-hat top padding', async () => {
    // The harness loads no Mantine stylesheet; unset, `var()` would zero every padding alike.
    document.documentElement.style.setProperty('--mantine-spacing-md', '16px');
    const view = await renderSidebar();
    const sidebar = () =>
      view.container.querySelector<HTMLElement>('[data-profile-redesign]') as HTMLElement;
    await vi.waitFor(() => expect(sidebar()).toBeTruthy());
    const padTop = () => parseFloat(getComputedStyle(sidebar()).paddingTop);

    React.act(() => setShown?.(true));
    await vi.waitFor(() =>
      expect(view.container.querySelector('[data-showcase-hat]')).toBeTruthy()
    );
    expect(padTop()).toBeGreaterThan(16);

    React.act(() => setShown?.(false));
    await vi.waitFor(() => expect(view.container.querySelector('[data-showcase-hat]')).toBeNull());
    expect(padTop()).toBe(16);
  });

  // The harness loads no Mantine stylesheet, so the avatar's own box is unmeasurable; the hat's
  // inline geometry is computed from the same avatar size.
  test('the redesign sizes the avatar, its hat and the hat room at sidebarAvatarSize', async () => {
    document.documentElement.style.setProperty('--mantine-spacing-md', '16px');
    const view = await renderSidebar();
    const hat = await wornHat(view);
    const layout = getAvatarHatLayout(undefined, constants.profile.sidebarAvatarSize);

    expect(parseFloat(hat.style.width)).toBeCloseTo(layout.width, 1);
    const sidebar = view.container.querySelector('[data-profile-redesign]') as HTMLElement;
    expect(parseFloat(getComputedStyle(sidebar).paddingTop)).toBeGreaterThanOrEqual(
      layout.overhangTop
    );
  });

  test('the legacy sidebar keeps its 144px avatar', async () => {
    const hat = await wornHat(await renderSidebar(false));
    expect(parseFloat(hat.style.width)).toBeCloseTo(getAvatarHatLayout(undefined, 144).width, 1);
  });

  test('the redesign makes room for a frame reaching above the avatar', async () => {
    document.documentElement.style.setProperty('--mantine-spacing-md', '16px');
    profile = framed;
    const view = await renderSidebar();
    const sidebar = () => view.container.querySelector<HTMLElement>('[data-profile-redesign]');
    await vi.waitFor(() => expect(sidebar()).toBeTruthy());
    expect(parseFloat(getComputedStyle(sidebar() as HTMLElement).paddingTop)).toBe(68);
  });

  test('a hat and a frame together get the room of the taller one', async () => {
    document.documentElement.style.setProperty('--mantine-spacing-md', '16px');
    // A moderator's -50 fit (88.54px above the 170px avatar) under the smallest hat, so the frame
    // is the taller of the two.
    const hat = { ...user.showcaseHat, fit: { size: 24 } };
    const offsets = { top: -50, right: -50, bottom: -50, left: -50 };
    const [worn] = framed.cosmetics;
    profile = {
      ...framed,
      showcaseHat: hat,
      cosmetics: [{ ...worn, cosmetic: { ...worn.cosmetic, data: { url: 'frame.png', offsets } } }],
    };
    const view = await renderSidebar();
    await wornHat(view);
    const sidebar = view.container.querySelector('[data-profile-redesign]') as HTMLElement;
    const hatRoom = avatarHatOverhang(hat, constants.profile.sidebarAvatarSize);
    expect(hatRoom).toBeLessThan(89);
    expect(parseFloat(getComputedStyle(sidebar).paddingTop)).toBe(89 + 4);
  });

  test('the legacy sidebar keeps its padding under a large frame', async () => {
    document.documentElement.style.setProperty('--mantine-spacing-md', '16px');
    profile = framed;
    const view = await renderSidebar(false);
    await vi.waitFor(() =>
      expect(view.container.querySelector('img[src*="frame.png"]')).toBeTruthy()
    );
    // The sidebar's root Stack is the first in document order.
    const sidebar = view.container.querySelector('.mantine-Stack-root') as HTMLElement;
    expect(parseFloat(getComputedStyle(sidebar).paddingTop)).toBe(16);
  });
});

describe('ProfileSidebar background art', () => {
  afterEach(() => {
    profile = user;
  });
  const PHONE = 390;
  const art = (view: Awaited<ReturnType<typeof renderSidebar>>) =>
    view.container.querySelector('img[src*="sidebar-art"]');

  // On phones the profile renders this sidebar inline at the top; the art must show there too.
  test('a phone-width redesigned sidebar draws the worn background art', async () => {
    profile = withSidebarArt;
    const view = await renderSidebar(true, PHONE);
    await vi.waitFor(() => expect(art(view)).toBeTruthy());
    // The art sits behind the sidebar's content, so the sidebar is its own positioned layer.
    const sidebar = view.container.querySelector('.mantine-Stack-root') as HTMLElement;
    expect(getComputedStyle(sidebar).position).toBe('relative');
    // The component harness loads no Tailwind, so the `isolate` utility is read as a class here.
    expect(sidebar.classList.contains('isolate')).toBe(true);
  });

  test('the legacy profile draws no background art at any width', async () => {
    profile = withSidebarArt;
    const view = await renderSidebar(false, PHONE);
    await vi.waitFor(() =>
      expect(view.container.querySelector('.mantine-Stack-root')).toBeTruthy()
    );
    expect(art(view)).toBeNull();
  });
});

// The art moves down by exactly what a hat or large frame adds to the padding above the picture, so
// the picture stays on the same point of the art.
describe('ProfileSidebar art follows the picture', () => {
  // The harness loads no Mantine stylesheet: Mantine writes a px padding as `rem()` over
  // `--mantine-scale`, which is unset here unless the test sets it.
  beforeEach(() => document.documentElement.style.setProperty('--mantine-scale', '1'));
  afterEach(() => {
    document.documentElement.style.removeProperty('--mantine-spacing-md');
    document.documentElement.style.removeProperty('--mantine-scale');
    profile = user;
  });
  const PHONE = 390;
  const artBox = (view: Awaited<ReturnType<typeof renderSidebar>>) =>
    view.container
      .querySelector<HTMLElement>('img[src*="sidebar-art"]')
      ?.closest<HTMLElement>('[class*="-z-10"]') ?? null;
  const rootStack = (view: Awaited<ReturnType<typeof renderSidebar>>) =>
    view.container.querySelector<HTMLElement>(
      '[data-profile-phone-redesign], [data-profile-redesign]'
    ) as HTMLElement;
  const hatted = { ...withSidebarArt, showcaseHat: user.showcaseHat };

  test('a phone gets the centred layout, with the art 4:3 across the block from the top', async () => {
    profile = withSidebarArt;
    const view = await renderSidebar(true, PHONE);
    await vi.waitFor(() => expect(artBox(view)).toBeTruthy());
    expect(view.container.querySelector('[data-profile-phone-redesign]')).toBeTruthy();
    // The block's width is measured after the first render.
    await vi.waitFor(() =>
      expect(parseFloat((artBox(view) as HTMLElement).style.height)).toBe(Math.round(PHONE * 0.75))
    );
    const art = artBox(view) as HTMLElement;
    expect(parseFloat(art.style.top)).toBe(0);
    const baseTop = Math.round(
      (PHONE * constants.profile.sidebarAvatarTop) / constants.profile.sidebarWidth
    );
    expect(parseFloat(getComputedStyle(rootStack(view)).paddingTop)).toBe(baseTop);
  });

  test('on a phone, a hat moves the art down by exactly the padding it adds', async () => {
    profile = hatted;
    const view = await renderSidebar(true, PHONE);
    React.act(() => setShown?.(true));
    await vi.waitFor(() =>
      expect(view.container.querySelector('[data-showcase-hat]')).toBeTruthy()
    );
    const art = artBox(view) as HTMLElement;
    const baseTop = Math.round(
      (PHONE * constants.profile.sidebarAvatarTop) / constants.profile.sidebarWidth
    );
    const avatarSize = Math.round(
      (PHONE * constants.profile.sidebarAvatarSize) / constants.profile.sidebarWidth
    );
    const top = Math.max(0, avatarHatOverhang(user.showcaseHat, avatarSize) + 4 - baseTop);
    expect(top).toBeGreaterThan(0);
    await vi.waitFor(() => expect(parseFloat(art.style.top)).toBe(top));
    expect(parseFloat(getComputedStyle(rootStack(view)).paddingTop)).toBe(baseTop + top);
  });

  test('on desktop, a hat moves the art down by exactly the padding it adds', async () => {
    document.documentElement.style.setProperty('--mantine-spacing-md', '16px');
    profile = hatted;
    const view = await renderSidebar(true);
    await vi.waitFor(() => expect(artBox(view)).toBeTruthy());
    React.act(() => setShown?.(false));
    await vi.waitFor(() => expect(view.container.querySelector('[data-showcase-hat]')).toBeNull());
    const art = artBox(view) as HTMLElement;
    const padTop = () => parseFloat(getComputedStyle(rootStack(view)).paddingTop);
    const plainPadTop = padTop();
    expect(parseFloat(art.style.top)).toBe(0);

    React.act(() => setShown?.(true));
    await vi.waitFor(() =>
      expect(view.container.querySelector('[data-showcase-hat]')).toBeTruthy()
    );
    expect(padTop()).toBeGreaterThan(plainPadTop);
    expect(parseFloat(art.style.top)).toBe(padTop() - plainPadTop);
  });
});

describe('ProfileSidebar phone actions', () => {
  afterEach(() => {
    profile = user;
  });

  test("a visitor on a phone gets Follow, with the member's shop as a Shop button", async () => {
    profile = { ...user, showcaseHat: null, creatorShopEnabled: true } as typeof profile;
    const view = await renderSidebar(true, 390, { creatorShop: true });
    const shop = () =>
      view.container.querySelector<HTMLAnchorElement>('a[href="/user/maker/shop"]');
    await vi.waitFor(() => expect(shop()).toBeTruthy());
    expect(view.container.querySelector('[data-profile-phone-redesign]')).toBeTruthy();
    expect(shop()?.textContent).toBe('Shop');
    expect(
      [...view.container.querySelectorAll('button')].some((b) => b.textContent?.trim() === 'Follow')
    ).toBe(true);
  });
});

// The phone badge row scrolls sideways and would clip a dropdown opened in place; the desktop
// sidebar keeps the theme's in-place dropdown.
describe('ProfileSidebar badge popover', () => {
  afterEach(() => {
    profile = user;
  });
  const withBadge = {
    ...user,
    showcaseHat: null,
    cosmetics: [
      {
        equippedAt: null,
        cosmetic: { id: 3, name: 'Night Owl', type: 'Badge', data: { url: 'badge.png' } },
      },
    ],
  };

  async function openBadge(width: number) {
    profile = withBadge;
    const view = await renderSidebar(true, width);
    const badge = () => view.container.querySelector<HTMLElement>('img[alt="Night Owl"]');
    await vi.waitFor(() => expect(badge()).toBeTruthy());
    React.act(() => (badge() as HTMLElement).click());
    const dropdown = () =>
      [...document.querySelectorAll<HTMLElement>('.mantine-Popover-dropdown')].find((el) =>
        el.textContent?.includes('Night Owl')
      );
    await vi.waitFor(() => expect(dropdown()).toBeTruthy());
    return { view, dropdown: dropdown() as HTMLElement };
  }

  test('on a phone the dropdown escapes the scrolling badge row', async () => {
    const { view, dropdown } = await openBadge(390);
    expect(view.container.querySelector('[data-profile-phone-redesign]')).toBeTruthy();
    expect(view.container.querySelector('.overflow-x-auto img[alt="Night Owl"]')).toBeTruthy();
    expect(dropdown.closest('.overflow-x-auto')).toBeNull();
  });

  test('on desktop the dropdown opens inside the sidebar', async () => {
    const { view, dropdown } = await openBadge(1000);
    const sidebar = view.container.querySelector('[data-profile-redesign]') as HTMLElement;
    expect(sidebar.contains(dropdown)).toBe(true);
  });
});
