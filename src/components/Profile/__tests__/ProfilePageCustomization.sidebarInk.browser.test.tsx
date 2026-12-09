import { Button, Text } from '@mantine/core';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { DomainLinkIcons } from '~/components/DomainIcon/DomainLinkIcons';
import { ProfilePageCustomization } from '~/components/Profile/ProfilePageCustomization';
import { installTrpcWire, renderWithTrpcWire } from '../../../../test/trpcWireHarness';
// The component project loads no Mantine CSS; the icons' colour comes from it.
import '@mantine/core/styles.css';

// The real customization component over the real tRPC client; only the server is fake.
let wire: ReturnType<typeof installTrpcWire>;
let sidebarColor: string;
beforeEach(() => {
  wire = installTrpcWire({
    'userProfile.customization': () => ({
      background: null,
      pageTheme: { sidebar: { color: sidebarColor } },
    }),
  });
});
afterEach(() => wire.restore());

function Sidebar() {
  return (
    <>
      <ProfilePageCustomization userId={1} />
      <div data-profile-sidebar>
        <Text data-testid="bio">A bio</Text>
        <DomainLinkIcons links={[{ url: 'https://github.com/someone' }]} size={24} iconSize={16} />
        <Button color="gray" variant="light" data-testid="show-all">
          Show all (12)
        </Button>
      </div>
    </>
  );
}

/** Renders the sidebar and waits until its colour rule has landed. */
async function renderSidebar(color: string) {
  sidebarColor = color;
  renderWithTrpcWire(<Sidebar />, {
    viewer: { id: 2, username: 'viewer' },
    flags: { profileRedesign: true },
  });
  const sidebar = () => document.querySelector<HTMLElement>('[data-profile-sidebar]');
  await expect
    .poll(() => (sidebar() ? getComputedStyle(sidebar()!).backgroundImage : ''))
    .toContain('linear-gradient');
  const link = sidebar()!.querySelector('a')!;
  const bio = document.querySelector<HTMLElement>('[data-testid="bio"]')!;
  const showAll = document.querySelector<HTMLElement>('[data-testid="show-all"]')!;
  return {
    linkColor: getComputedStyle(link).color,
    bioColor: getComputedStyle(bio).color,
    showAllColor: getComputedStyle(showAll).color,
  };
}

describe('ProfilePageCustomization sidebar ink', () => {
  test('on a white sidebar the profile links take the dark ink, like the bio', async () => {
    const { linkColor, bioColor, showAllColor } = await renderSidebar('#ffffff');
    expect(bioColor).toBe('rgb(33, 37, 41)');
    expect(linkColor).toBe(bioColor);
    // Gray light buttons get a forced dark background on a light sidebar, so keep their own text.
    expect(showAllColor).not.toBe(bioColor);
  });

  test('on a dark sidebar the profile links take the light ink', async () => {
    const { linkColor } = await renderSidebar('#101113');
    expect(linkColor).toBe('rgb(193, 194, 197)');
  });
});
