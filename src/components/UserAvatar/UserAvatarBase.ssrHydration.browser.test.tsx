import { MantineProvider } from '@mantine/core';
import type { Root } from 'react-dom/client';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { UserAvatarBase } from '~/components/UserAvatar/UserAvatarBase';
import { viewerWrapper } from '../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';

/**
 * The server renders the scheme from the `mantine-color-scheme` cookie (else dark); the browser's
 * first render reads Mantine's localStorage choice. A light-mode viewer without the cookie got a
 * header avatar background that was white on the server and black while hydrating:
 * "Prop `style` did not match".
 */

const Viewer = viewerWrapper({ user: { id: 1 }, flags: { canViewNsfw: true } });

const HYDRATION_RE =
  /(Hydration failed|An error occurred during hydration|The server HTML was replaced|Expected server HTML|did not match)/i;

const baseUser = { id: 1, username: 'tester', image: null, deletedAt: null, cosmetics: [] };
const withPicture = {
  ...baseUser,
  profilePicture: { id: 10, url: 'abc', nsfwLevel: 1, ingestion: 'Scanned', type: 'image' },
};

// React warns about one mismatch per page, so both branches (initials Avatar, picture Paper)
// hydrate in one tree rather than one test each.
function Tree() {
  return (
    <ScriptedTrpcNetwork answer={() => undefined}>
      <Viewer>
        <MantineProvider defaultColorScheme="dark">
          <UserAvatarBase user={{ ...baseUser, profilePicture: null } as never} size="md" />
          <UserAvatarBase user={withPicture as never} size="md" />
        </MantineProvider>
      </Viewer>
    </ScriptedTrpcNetwork>
  );
}

let errors: string[] = [];
const roots: Root[] = [];
const containers: HTMLElement[] = [];

beforeEach(() => {
  localStorage.clear();
  errors = [];
  const original = console.error;
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(' '));
    original.apply(console, args as []);
  });
});

afterEach(() => {
  for (const r of roots.splice(0)) r.unmount();
  for (const c of containers.splice(0)) c.remove();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('the user avatar on a hard refresh', () => {
  test('hydrates without a mismatch when the saved scheme is light and the server rendered dark', async () => {
    const html = renderToString(<Tree />);
    errors = [];

    localStorage.setItem('mantine-color-scheme-value', 'light');
    const container = document.createElement('div');
    container.innerHTML = html;
    document.body.appendChild(container);
    containers.push(container);
    const recoverable: string[] = [];
    roots.push(
      hydrateRoot(container, <Tree />, {
        onRecoverableError: (err) =>
          recoverable.push(err instanceof Error ? err.message : String(err)),
      })
    );
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));

    expect(recoverable).toEqual([]);
    expect(errors.filter((e) => HYDRATION_RE.test(e))).toEqual([]);
    // The picture branch rendered too (the other avatar is initials).
    expect(container.querySelectorAll('img, video')).toHaveLength(1);
  });
});
