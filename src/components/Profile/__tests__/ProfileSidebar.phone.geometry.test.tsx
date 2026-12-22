import { MantineThemeProvider } from '@mantine/core';
import { afterEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { cleanup } from 'vitest-browser-react';
import {
  box,
  LOADABLE_IMAGE_DATA_URI,
  NARROW_PHONE_VIEWPORT,
  renderAtViewport,
} from '../../../../test/geometry-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';
import { AccountProvider } from '~/components/CivitaiWrapped/AccountProvider';
import {
  FixedSessionProvider,
  SignedOutSessionProvider,
} from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
import { ProfileSidebar } from '~/components/Profile/ProfileSidebar';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import { FixedFeatureFlagsProvider } from '~/providers/FeatureFlagsContext';
import { theme as siteTheme } from '~/providers/ThemeProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';

afterEach(() => cleanup());

// Distinct URLs: badges sharing an image are shown once.
const badge = (id: number) => ({
  equippedAt: null,
  cosmetic: {
    id,
    name: `Badge ${id}`,
    type: 'Badge',
    data: { url: `${LOADABLE_IMAGE_DATA_URI}#${id}` },
  },
});

const profileUser = {
  id: 7,
  username: 'maker',
  image: null,
  profilePicture: null,
  deletedAt: null,
  bannedAt: null,
  muted: false,
  memorial: null,
  rank: null,
  creatorShopEnabled: true,
  cosmetics: [badge(1), badge(2), badge(3)],
  links: [],
  stats: null,
  showcaseHat: null,
  profile: {
    location: null,
    bio: null,
    badgeId: null,
    showcaseItems: [],
    privacySettings: { highlightedBadgeIds: [1] },
  },
};

const answer = (path: string) => (path === 'userProfile.get' ? profileUser : undefined);

async function renderPhoneSidebar({
  signedIn = false,
  flags = {},
}: { signedIn?: boolean; flags?: Partial<FeatureAccess> } = {}) {
  const sidebar = (
    <MantineThemeProvider theme={siteTheme}>
      <ScriptedTrpcNetwork answer={answer}>
        <FixedFeatureFlagsProvider
          flags={{ profileRedesign: true, creatorShop: true, buzz: true, ...flags }}
        >
          <AccountProvider>
            <BrowserSettingsProvider>
              <ContainerProvider
                containerName="main"
                style={{ width: NARROW_PHONE_VIEWPORT.width }}
              >
                {/* The phone page's gutter and the card ProfileHeader puts the sidebar in. */}
                <div className="px-1.5">
                  <div className="rounded-xl border border-solid border-dark-4">
                    <ProfileSidebar username="maker" />
                  </div>
                </div>
              </ContainerProvider>
            </BrowserSettingsProvider>
          </AccountProvider>
        </FixedFeatureFlagsProvider>
      </ScriptedTrpcNetwork>
    </MantineThemeProvider>
  );
  const { observed } = await renderAtViewport(
    signedIn ? (
      <FixedSessionProvider user={{ id: 99, username: 'visitor' }}>{sidebar}</FixedSessionProvider>
    ) : (
      <SignedOutSessionProvider>{sidebar}</SignedOutSessionProvider>
    ),
    NARROW_PHONE_VIEWPORT
  );
  expect(observed.width).toBe(360);
  await expect.element(page.getByRole('link', { name: 'Shop' })).toBeInTheDocument();
}

const shopLabel = () =>
  page.getByRole('link', { name: 'Shop' }).element().querySelector('.mantine-Button-label')!;

const badgeBox = (name: string) => page.getByAltText(name).element().parentElement!;

describe('ProfileSidebar on a 360px phone', () => {
  test('signed out, Tip and Shop share the row and "Shop" is not cut off', async () => {
    await renderPhoneSidebar();
    const label = shopLabel();
    expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth);
    const row = page.getByRole('link', { name: 'Shop' }).element().parentElement!;
    expect(box(row.lastElementChild!).right).toBeCloseTo(box(row).right, 0);
  });

  test('with Tip, Chat and Shop on one row, "Shop" still fits', async () => {
    await renderPhoneSidebar({ signedIn: true, flags: { chat: true } });
    await expect.element(page.getByRole('button', { name: 'Chat' })).toBeInTheDocument();
    const label = shopLabel();
    expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth);
  });

  test('a pressed badge stays inside the badge row and shows enlarged in its popover', async () => {
    await renderPhoneSidebar();
    const before = box(badgeBox('Badge 2'));
    await page.getByAltText('Badge 2').click();
    await expect.element(page.getByText('Badge 2', { exact: true })).toBeVisible();

    expect(box(badgeBox('Badge 2')).height).toBe(before.height);
    const dropdown = page
      .getByText('Badge 2', { exact: true })
      .element()
      .closest('[role="dialog"]')!;
    const enlarged = dropdown.querySelector('img')!;
    expect(box(enlarged).width).toBeGreaterThan(before.width);
  });

  test('a highlighted badge is outlined from its own shape, not ringed by a circle', async () => {
    await renderPhoneSidebar();
    const highlighted = badgeBox('Badge 1');
    await expect.element(page.getByAltText('Badge 1')).toBeInTheDocument();

    // A Tailwind ring is a box-shadow on the badge's wrapper.
    expect(getComputedStyle(highlighted.parentElement!).boxShadow).toBe('none');
    expect(getComputedStyle(highlighted).filter).toContain('drop-shadow');
    expect(getComputedStyle(badgeBox('Badge 2')).filter).toBe('none');
  });
});
