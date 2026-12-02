import * as React from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { AccountProvider } from '~/components/CivitaiWrapped/AccountProvider';
import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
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

const answer = (path: string) => (path === 'userProfile.get' ? user : undefined);

let setShown: ((shown: boolean) => void) | undefined;
function Setter() {
  const setState = useBrowsingSettings((x) => x.setState);
  setShown = (shown) => setState({ showEventCosmetics: shown });
  return null;
}

async function renderSidebar(profileRedesign = true) {
  return renderWithProviders(
    <ScriptedTrpcNetwork answer={answer}>
      <FeatureFlagsProvider flags={{ profileRedesign } as FeatureAccess}>
        <AccountProvider>
          <BrowserSettingsProvider>
            <Setter />
            <ContainerProvider containerName="main" style={{ width: 1000 }}>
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

describe('ProfileSidebar showcase-hat room', () => {
  afterEach(() => document.documentElement.style.removeProperty('--mantine-spacing-md'));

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
});
