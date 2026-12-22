import { useState } from 'react';
import { describe, expect, test } from 'vitest';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { BrowsingLevelProvider } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { CivitaiSessionProvider } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { seedLandingBrowsingLevel } from '~/components/Model/Landing/models-landing-seed';
import { NsfwLevel } from '~/server/common/enums';
import { AppProvider } from '~/providers/AppProvider';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import { FixedFeatureFlagsProvider } from '~/providers/FeatureFlagsContext';
import { SessionProvider } from '~/providers/SessionProvider';
import type { UserContentSettings } from '~/server/schema/user.schema';
import type { ColorDomain } from '~/shared/constants/domain.constants';
import { Flags } from '~/shared/utils/flags';
import type { Session } from '~/types/session';
import { trpc } from '~/utils/trpc';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';

/**
 * The seed's server-side level against the client's own: the real session, browsing-settings and
 * browsing-level providers, given what `_app` hands them (session, `getSettings` seed, domain,
 * `canViewNsfw`), and the level `useBrowsingLevelDebounced` answers on the first render, which is
 * what the landing's queries carry at hydration. `seedLandingBrowsingLevel` must equal it, or the
 * prefetched key is not the client's (a hydration mismatch, then a refetch).
 */

const PG_R = Flags.arrayToInstance([NsfwLevel.PG, NsfwLevel.R]);
const WITH_BLOCKED = Flags.addFlag(PG_R, NsfwLevel.Blocked);

type Viewer = {
  user: { browsingLevel: number; showNsfw: boolean; isModerator?: boolean } | null;
  settingsShowNsfw?: boolean;
  domain: ColorDomain;
  canViewNsfw: boolean;
};

function SettingsSeed({ settings, children }: { settings?: object; children: React.ReactNode }) {
  const utils = trpc.useUtils();
  // `_app` seeds `user.getSettings` before anything renders.
  useState(() => settings && utils.user.getSettings.setData(undefined, settings as never));
  return <>{children}</>;
}

function Probe({ onLevel }: { onLevel: (level: number) => void }) {
  const level = useBrowsingLevelDebounced();
  // The first render's value: the one the landing's hydrating queries carry.
  useState(() => onLevel(level));
  return null;
}

async function clientLevel({ user, settingsShowNsfw, domain, canViewNsfw }: Viewer) {
  let level: number | undefined;
  const session: Session | null = user
    ? ({ user: { id: 9, username: 'viewer', blurNsfw: true, onboarding: 15, ...user } } as Session)
    : null;
  const settings =
    user && settingsShowNsfw !== undefined ? { showNsfw: settingsShowNsfw } : user ? {} : undefined;
  renderWithProviders(
    <ScriptedTrpcNetwork answer={() => undefined} staleTime={Infinity}>
      <SettingsSeed settings={settings}>
        <AppProvider
          settings={(settings ?? {}) as UserContentSettings}
          seed={1}
          canIndex={false}
          liveNow={false}
          domain={domain}
          host="civitai.com"
          serverDomains={
            {
              blue: { primary: 'civitai.com', aliases: [] },
              red: { primary: 'civitai.red', aliases: [] },
              green: { primary: 'civitai.green', aliases: [] },
            } as never
          }
          availableOAuthProviders={[]}
          verifiedBot={null}
          isAuthed={!!user}
        >
          <SessionProvider session={session} refetchOnWindowFocus={false}>
            <FixedFeatureFlagsProvider flags={{ canViewNsfw }}>
              <CivitaiSessionProvider>
                <BrowserSettingsProvider>
                  <BrowsingLevelProvider>
                    <Probe onLevel={(value) => (level = value)} />
                  </BrowsingLevelProvider>
                </BrowserSettingsProvider>
              </CivitaiSessionProvider>
            </FixedFeatureFlagsProvider>
          </SessionProvider>
        </AppProvider>
      </SettingsSeed>
    </ScriptedTrpcNetwork>
  );
  await expect.poll(() => level).not.toBeUndefined();
  return level;
}

const serverLevel = ({ user, settingsShowNsfw, domain, canViewNsfw }: Viewer) =>
  seedLandingBrowsingLevel({
    user,
    settingsShowNsfw,
    allowMatureContent: domain !== 'green',
    isRestricted: false,
    verifiedBot: false,
    canViewNsfw,
  });

describe('the seed asks with the level the client will', () => {
  test.each<[string, Viewer]>([
    ['signed out', { user: null, domain: 'red', canViewNsfw: true }],
    [
      // C2: the client keeps the bit as saved.
      "a non-moderator's saved Blocked bit",
      { user: { browsingLevel: WITH_BLOCKED, showNsfw: true }, domain: 'red', canViewNsfw: true },
    ],
    [
      'a moderator with Blocked',
      {
        user: { browsingLevel: WITH_BLOCKED, showNsfw: true, isModerator: true },
        domain: 'red',
        canViewNsfw: true,
      },
    ],
    [
      'mature content off in settings, on in the session',
      {
        user: { browsingLevel: PG_R, showNsfw: true },
        settingsShowNsfw: false,
        domain: 'red',
        canViewNsfw: true,
      },
    ],
    [
      'a signed-in viewer the domain caps',
      { user: { browsingLevel: PG_R, showNsfw: true }, domain: 'blue', canViewNsfw: false },
    ],
    [
      'the green domain',
      { user: { browsingLevel: PG_R, showNsfw: true }, domain: 'green', canViewNsfw: false },
    ],
  ])('%s', async (_, viewer) => {
    expect(serverLevel(viewer)).toBe(await clientLevel(viewer));
  });

  test('control: the Blocked case keeps the bit, so it is not passing on a stripped level', async () => {
    const viewer: Viewer = {
      user: { browsingLevel: WITH_BLOCKED, showNsfw: true },
      domain: 'red',
      canViewNsfw: true,
    };
    expect(await clientLevel(viewer)).toBe(WITH_BLOCKED);
  });
});
