// @vitest-environment happy-dom
import { MantineProvider } from '@mantine/core';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import type { act as actType } from 'react-dom/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptyApiTrpcWrapper } from '~/__tests__/empty-api-trpc';

const act = (React as unknown as { act: typeof actType }).act;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const viewer = vi.hoisted(() => ({ isModerator: false }));
vi.mock('~/components/Image/ImageProvider', () => ({
  useImageContext: () => ({ isModerator: viewer.isModerator }),
}));

const { NeedsReviewBadge } = await import('~/components/Image/ContextMenu/NeedsReviewBadge');
const WithTrpc = await emptyApiTrpcWrapper();
type BadgeImage = React.ComponentProps<typeof NeedsReviewBadge>['image'];

let root: ReturnType<typeof createRoot> | undefined;
let host: HTMLElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  document.body.innerHTML = '';
});

function renderBadge(image: Partial<BadgeImage>) {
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
          React.createElement(NeedsReviewBadge, { image: image as BadgeImage })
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
    viewer.isModerator = false;
    const svg = renderBadge({ id: 501, needsReview: null, ingestion: 'Blocked' });
    expect(hasIcon(svg, 'alert-triangle')).toBe(true);
    expect(hasIcon(svg, 'recycle')).toBe(false);
    expect(openBadge(svg)).toEqual([]);
  });

  it('shows an image waiting on review as the plain flag, with no Approve or Reject', () => {
    viewer.isModerator = false;
    const svg = renderBadge({ id: 502, needsReview: 'minor', ingestion: 'Scanned' });
    expect(hasIcon(svg, 'alert-triangle')).toBe(true);
    expect(openBadge(svg)).toEqual([]);
  });
});

// The same render, as a moderator, does open the menus: the empty lists above are not blindness.
describe('NeedsReviewBadge for a moderator', () => {
  it('offers Restore on a blocked image', () => {
    viewer.isModerator = true;
    const svg = renderBadge({ id: 503, needsReview: null, ingestion: 'Blocked' });
    expect(hasIcon(svg, 'recycle')).toBe(true);
    expect(openBadge(svg)).toEqual(['Restore']);
  });

  it('offers Approve and Reject on an image waiting on review', () => {
    viewer.isModerator = true;
    const svg = renderBadge({ id: 504, needsReview: 'minor', ingestion: 'Scanned' });
    expect(openBadge(svg)).toEqual(['Approve', 'Reject']);
  });
});
