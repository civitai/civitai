// @vitest-environment happy-dom
import { MantineProvider } from '@mantine/core';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { emptyApiTrpcWrapper } from '~/__tests__/empty-api-trpc';
import { FixedSessionProvider } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { ImageProvider } from '~/components/Image/ImageProvider';

const act = (React as unknown as { act: (callback: () => void) => void }).act;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { NeedsReviewBadge } = await import('~/components/Image/ContextMenu/NeedsReviewBadge');
const WithTrpc = await emptyApiTrpcWrapper();
type BadgeImage = React.ComponentProps<typeof NeedsReviewBadge>['image'];
// Both providers type `children` as a required prop; here it goes in as createElement's third argument.
type SessionProps = React.ComponentProps<typeof FixedSessionProvider>;
type ImageProps = React.ComponentProps<typeof ImageProvider>;

let root: ReturnType<typeof createRoot> | undefined;
let host: HTMLElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  document.body.innerHTML = '';
});

function renderBadge(
  isModerator: boolean,
  image: Pick<BadgeImage, 'id' | 'needsReview' | 'ingestion'>
) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root!.render(
      React.createElement(
        WithTrpc,
        null,
        React.createElement(
          MantineProvider,
          // env 'test' drops Mantine's open transition, so the dropdown mounts within act().
          { env: 'test' },
          // The real ImageProvider reads isModerator from the signed-in session.
          React.createElement(
            FixedSessionProvider,
            { user: { id: 9, isModerator } } as SessionProps,
            React.createElement(
              ImageProvider,
              { id: image.id, userId: 7 } as ImageProps,
              React.createElement(NeedsReviewBadge, { image: image as BadgeImage })
            )
          )
        )
      )
    )
  );
  const svg = host.querySelector('svg');
  expect(svg, 'the badge renders').not.toBeNull();
  return svg!;
}

/** Exact class tokens: `tabler-icon-recycle`, never a substring match. */
const hasIcon = (svg: Element, name: string) => svg.classList.contains(`tabler-icon-${name}`);

/** Clicks the badge and returns the text of every menu item it opened. */
function openBadge(svg: Element) {
  act(() => (svg.parentElement as HTMLElement).click());
  return Array.from(document.querySelectorAll('[role="menuitem"]')).map((el) =>
    el.textContent?.trim()
  );
}

describe('NeedsReviewBadge for a viewer who is not a moderator', () => {
  it('shows a blocked image as the plain flag, with no Restore', () => {
    const svg = renderBadge(false, { id: 501, needsReview: null, ingestion: 'Blocked' });
    expect(hasIcon(svg, 'alert-triangle')).toBe(true);
    expect(hasIcon(svg, 'recycle')).toBe(false);
    expect(openBadge(svg)).toEqual([]);
  });

  it('shows an image waiting on review as the plain flag, with no Approve or Reject', () => {
    const svg = renderBadge(false, { id: 502, needsReview: 'minor', ingestion: 'Scanned' });
    expect(hasIcon(svg, 'alert-triangle')).toBe(true);
    expect(openBadge(svg)).toEqual([]);
  });
});

// The same render, as a moderator, does open the menus: the empty lists above are not blindness.
describe('NeedsReviewBadge for a moderator', () => {
  it('offers Restore on a blocked image', () => {
    const svg = renderBadge(true, { id: 503, needsReview: null, ingestion: 'Blocked' });
    expect(hasIcon(svg, 'recycle')).toBe(true);
    expect(openBadge(svg)).toEqual(['Restore']);
  });

  it('offers Approve and Reject on an image waiting on review', () => {
    const svg = renderBadge(true, { id: 504, needsReview: 'minor', ingestion: 'Scanned' });
    expect(openBadge(svg)).toEqual(['Approve', 'Reject']);
  });
});
