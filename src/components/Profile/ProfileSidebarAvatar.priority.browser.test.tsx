import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { cleanup } from 'vitest-browser-react';
import { ProfileSidebarAvatar } from '~/components/Profile/ProfileSidebarHead';
import { UserAvatar } from '~/components/UserAvatar/UserAvatar';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';
import { LOADABLE_IMAGE_DATA_URI, renderWithProviders } from '../../../test/component-setup';

// The profile page's own avatar is a priority image; an avatar anywhere else is not.
// Real components throughout; only the network is scripted (and answers nothing).

const user = {
  id: 2,
  username: 'someone',
  image: null,
  deletedAt: null,
  cosmetics: [],
  profilePicture: {
    id: 10,
    url: LOADABLE_IMAGE_DATA_URI,
    type: 'image',
    ingestion: 'Scanned',
    nsfwLevel: 1,
    name: 'avatar.jpeg',
    metadata: null,
    hash: null,
    width: 450,
    height: 450,
  },
} as unknown as React.ComponentProps<typeof UserAvatar>['user'];

/** The avatar <img>'s fetchpriority at each insertion, so a re-render cannot hide it. */
const mounted: (string | null)[] = [];
const imgObserver = new MutationObserver((mutations) => {
  for (const { addedNodes } of mutations)
    for (const node of addedNodes)
      if (node instanceof Element)
        for (const img of [node, ...node.querySelectorAll('img')])
          if (img instanceof HTMLImageElement && img.alt === "someone's Avatar")
            mounted.push(img.getAttribute('fetchpriority'));
});
imgObserver.observe(document.body, { childList: true, subtree: true });

function renderAvatar(ui: React.ReactElement) {
  return renderWithProviders(
    <ScriptedTrpcNetwork answer={() => undefined}>
      <BrowserSettingsProvider>{ui}</BrowserSettingsProvider>
    </ScriptedTrpcNetwork>
  );
}

beforeEach(() => {
  mounted.length = 0;
});
afterEach(() => cleanup());

describe('profile avatar priority', () => {
  test("the profile page's own avatar mounts at high fetch priority", async () => {
    renderAvatar(<ProfileSidebarAvatar user={user!} avatarSize={96} size="xl" />);
    await expect.poll(() => mounted.length, { timeout: 5000 }).toBeGreaterThan(0);
    expect(new Set(mounted)).toEqual(new Set(['high']));
  });

  test('an avatar anywhere else does not', async () => {
    renderAvatar(<UserAvatar user={user} size="xl" withHoverCard={false} />);
    await expect.poll(() => mounted.length, { timeout: 5000 }).toBeGreaterThan(0);
    expect(new Set(mounted)).toEqual(new Set([null]));
  });
});
