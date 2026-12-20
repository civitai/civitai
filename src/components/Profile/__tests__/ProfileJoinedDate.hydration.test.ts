// @vitest-environment happy-dom
import { MantineProvider } from '@mantine/core';
import { createElement } from 'react';
import type { ComponentType, ReactElement, ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { SignedOutSessionProvider } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { ProfileJoinedDate } from '~/components/Profile/ProfileJoinedDate';
import { ProfileSidebarName } from '~/components/Profile/ProfileSidebarHead';
import { FixedFeatureFlagsProvider } from '~/providers/FeatureFlagsContext';
import { IsClientProvider } from '~/providers/IsClientProvider';

/** A provider around `child`, passed as createElement's children argument (not a prop). */
function wrap<P extends { children?: ReactNode }>(
  Provider: ComponentType<P>,
  props: Omit<P, 'children'>,
  child: ReactNode
) {
  return createElement(Provider, props as P, child);
}

/**
 * The server renders in UTC; a viewer's browser renders in its own zone. The vitest config pins
 * `TZ=UTC` for the whole run, which hides exactly this bug, so each test renders the server HTML
 * under UTC and hydrates it under a zone where the account's creation instant falls on another day.
 * Both renders sit under `IsClientProvider`, as `_app` mounts it.
 *
 * Mismatch detector: `hydrateRoot`'s `onRecoverableError`. The flag-off tests are the control: they
 * must report the mismatch, or the zone switch did not take effect and a flag-on pass means nothing.
 */

// 03:00 UTC on Nov 13 is 21:00 on Nov 12 in Chicago.
const createdAt = new Date('2022-11-13T03:00:00.000Z');
const VIEWER_TZ = 'America/Chicago';

const originalTz = process.env.TZ;
const roots: Root[] = [];
const containers: HTMLElement[] = [];

afterEach(() => {
  roots.splice(0).forEach((root) => root.unmount());
  containers.splice(0).forEach((container) => container.remove());
  process.env.TZ = originalTz;
});

async function settle() {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

async function serverThenBrowser(tree: ReactElement) {
  const element = wrap(IsClientProvider, {}, tree);
  process.env.TZ = 'UTC';
  const html = renderToString(element);

  process.env.TZ = VIEWER_TZ;
  // Positive control on the zone switch itself: the same instant reads as another day now.
  expect(createdAt.getDate()).toBe(12);

  const container = document.createElement('div');
  container.innerHTML = html;
  document.body.appendChild(container);
  containers.push(container);
  const recoverable: string[] = [];
  roots.push(
    hydrateRoot(container, element, {
      onRecoverableError: (err) =>
        recoverable.push(err instanceof Error ? err.message : String(err)),
    })
  );
  await settle();
  // MantineProvider adds a <style> and the name is a Text too: read the "Joined" line alone.
  const joined = [...container.querySelectorAll('.mantine-Text-root')].find((el) =>
    el.textContent?.startsWith('Joined')
  );
  const text = (joined ?? container).textContent;
  return { html, recoverable, text };
}

const joinedDate = (hydrationSafe: boolean) =>
  createElement(ProfileJoinedDate, { createdAt, hydrationSafe });

/**
 * The real parent (and the real `Username` beside the date), signed out as the slow arm is, reading
 * `profileJoinedDateHydrationSafe` from the flags provider.
 */
const sidebarName = (flag: boolean) =>
  wrap(
    MantineProvider,
    {},
    wrap(
      SignedOutSessionProvider,
      {},
      wrap(
        FixedFeatureFlagsProvider,
        { flags: { profileJoinedDateHydrationSafe: flag } },
        createElement(ProfileSidebarName, {
          user: { id: 1, username: 'tester', createdAt, cosmetics: [] },
        })
      )
    )
  );

describe('the profile "Joined" date on a hard load', () => {
  it('flag on: the server and hydrating renders agree, then the viewer sees their own day', async () => {
    const { html, recoverable, text } = await serverThenBrowser(joinedDate(true));
    expect(html).toBe('Nov 13, 2022');
    expect(recoverable).toEqual([]);
    expect(text).toBe('Nov 12, 2022');
  });

  it('flag off: unchanged, so the server and browser days differ and hydration fails', async () => {
    const { html, recoverable, text } = await serverThenBrowser(joinedDate(false));
    expect(html).toBe('Nov 13, 2022');
    expect(recoverable.length).toBeGreaterThan(0);
    expect(text).toBe('Nov 12, 2022');
  });

  it('a viewer in UTC sees the same day with the flag on or off', async () => {
    process.env.TZ = 'UTC';
    for (const hydrationSafe of [true, false]) {
      expect(renderToString(joinedDate(hydrationSafe))).toBe('Nov 13, 2022');
    }
  });
});

describe('the profile sidebar name, wired to profileJoinedDateHydrationSafe', () => {
  it("flag on: hydrates without a mismatch and ends on the viewer's day", async () => {
    const { html, recoverable, text } = await serverThenBrowser(sidebarName(true));
    expect(html).toContain('Nov 13, 2022');
    // The real name rendered beside it, so the tree hydrated is the one the page ships.
    expect(html).toContain('tester');
    expect(recoverable).toEqual([]);
    expect(text).toBe('Joined Nov 12, 2022');
  });

  it('flag off: the mismatch is still there (control)', async () => {
    const { recoverable, text } = await serverThenBrowser(sidebarName(false));
    expect(recoverable.length).toBeGreaterThan(0);
    expect(text).toBe('Joined Nov 12, 2022');
  });
});
