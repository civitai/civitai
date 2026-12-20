// @vitest-environment happy-dom
import { createElement } from 'react';
import type { Root } from 'react-dom/client';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { ProfileJoinedDate } from '~/components/Profile/ProfileJoinedDate';

/**
 * The server renders in UTC; a viewer's browser renders in its own zone. The vitest config pins
 * `TZ=UTC` for the whole run, which hides exactly this bug, so each test renders the server HTML
 * under UTC and hydrates it under a zone where the account's creation instant falls on another day.
 *
 * Mismatch detector: `hydrateRoot`'s `onRecoverableError`. The flag-off test is the control: it must
 * report the mismatch, or the zone switch did not take effect and the flag-on pass means nothing.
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

async function serverThenBrowser(hydrationSafe: boolean) {
  process.env.TZ = 'UTC';
  const element = createElement(ProfileJoinedDate, { createdAt, hydrationSafe });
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
  return { html, recoverable, text: container.textContent };
}

describe('the profile "Joined" date on a hard load', () => {
  it('flag on: the server and hydrating renders agree, then the viewer sees their own day', async () => {
    const { html, recoverable, text } = await serverThenBrowser(true);
    expect(html).toBe('Nov 13, 2022');
    expect(recoverable).toEqual([]);
    expect(text).toBe('Nov 12, 2022');
  });

  it('flag off: unchanged, so the server and browser days differ and hydration fails', async () => {
    const { html, recoverable, text } = await serverThenBrowser(false);
    expect(html).toBe('Nov 13, 2022');
    expect(recoverable.length).toBeGreaterThan(0);
    expect(text).toBe('Nov 12, 2022');
  });

  it('a viewer in UTC sees the same day with the flag on or off', async () => {
    process.env.TZ = 'UTC';
    for (const hydrationSafe of [true, false]) {
      expect(renderToString(createElement(ProfileJoinedDate, { createdAt, hydrationSafe }))).toBe(
        'Nov 13, 2022'
      );
    }
  });
});
