import { MantineProvider } from '@mantine/core';
import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { PHONE_VIEWPORT, renderAtViewport } from '../../../../test/geometry-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';
import { EventNavBanners } from '~/components/AppLayout/NavAnnouncementSlot/NavAnnouncementSlot';
import {
  FixedSessionProvider,
  SignedOutSessionProvider,
} from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { theme } from '~/providers/ThemeProvider';
import type { NavBanner } from '~/shared/constants/nav-banner.constants';
import { trpc } from '~/utils/trpc';

const strip = (id: string, title: string): NavBanner => ({
  id,
  title,
  accent: 'Add your ornament.',
  text: 'Fill the trees together, Dec 1 to Jan 1.',
  href: '/events/treefarm2026',
  cta: 'Hang yours',
  background: '#14183a',
  dismissible: true,
  priority: 1,
});
const BANNERS = [strip('event:treefarm2026', 'Holiday Tree Farm')];
const DESKTOP = { width: 1280, height: 800 };

// Reads the badge's query from the same cache: once this shows, the badge has rendered the answer.
function ReadyCountAnswered() {
  const { isSuccess } = trpc.treeFarm.getReadyCount.useQuery(undefined, { enabled: false });
  return isSuccess ? <span data-testid="ready-count-answered" /> : null;
}

async function renderStrips(opts: { signedIn: boolean; ready: number }, viewport = DESKTOP) {
  const asked: string[] = [];
  const answer = (path: string) => {
    asked.push(path);
    if (path === 'event.getNavBanners') return BANNERS;
    if (path === 'treeFarm.getReadyCount') return opts.ready;
    return undefined;
  };
  const strips = (
    <>
      <EventNavBanners />
      <ReadyCountAnswered />
    </>
  );
  await renderAtViewport(
    <MantineProvider theme={theme}>
      <ScriptedTrpcNetwork staleTime={Infinity} answer={answer}>
        {opts.signedIn ? (
          <FixedSessionProvider user={{ id: 1, username: 'me' }}>{strips}</FixedSessionProvider>
        ) : (
          <SignedOutSessionProvider>{strips}</SignedOutSessionProvider>
        )}
      </ScriptedTrpcNetwork>
    </MantineProvider>,
    viewport
  );
  await expect.element(page.getByText('Holiday Tree Farm')).toBeVisible();
  return asked;
}

const badges = () => document.querySelectorAll('[data-testid="tree-farm-ready-count"]');

describe('the Tree Farm strip shows the viewer how many ornaments are ready to hang', () => {
  for (const [label, viewport] of [
    ['desktop', DESKTOP],
    ['390px phone', PHONE_VIEWPORT],
  ] as const) {
    test(`signed in with 3 ready, inside the Tree Farm strip (${label})`, async () => {
      await renderStrips({ signedIn: true, ready: 3 }, viewport);
      const badge = page.getByTestId('tree-farm-ready-count');
      await expect.element(badge).toHaveTextContent('3 ready to hang');
      expect(badges()).toHaveLength(1);

      const [treeFarm] = [...document.querySelectorAll('[data-testid="nav-banner"]')];
      expect(treeFarm.contains(badges()[0])).toBe(true);
      const b = badges()[0].getBoundingClientRect();
      const s = treeFarm.getBoundingClientRect();
      expect({ width: b.width > 0, inside: b.left >= s.left && b.right <= s.right }).toEqual({
        width: true,
        inside: true,
      });
    });
  }

  test('shows nothing at 0', async () => {
    await renderStrips({ signedIn: true, ready: 0 });
    await expect.element(page.getByTestId('ready-count-answered')).toBeInTheDocument();
    expect(badges()).toHaveLength(0);
  });

  test('signed out: never asks for the count and shows nothing', async () => {
    const asked = await renderStrips({ signedIn: false, ready: 3 });
    expect(asked).not.toContain('treeFarm.getReadyCount');
    expect(badges()).toHaveLength(0);
  });
});
