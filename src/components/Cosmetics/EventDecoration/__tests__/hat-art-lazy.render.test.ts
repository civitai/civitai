// @vitest-environment happy-dom
import { MantineProvider } from '@mantine/core';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import type { act as actType } from 'react-dom/test-utils';
import { afterEach, describe, expect, it } from 'vitest';

// Every card in a feed wears a hat during an event, so an eager hat image downloads one per card
// before the cards themselves scroll into view (~170 on the signed-out home page).

const act = (React as unknown as { act: typeof actType }).act;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { EventDecorationOverlay } = await import(
  '~/components/Cosmetics/EventDecoration/EventDecorationOverlay'
);
const { AvatarHat } = await import('~/components/Cosmetics/EventDecoration/AvatarHat');

let host: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

function renderImg(element: React.ReactElement) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(React.createElement(MantineProvider, null, element)));
  return host.querySelector('img');
}

describe('hat art', () => {
  it('waits for a card hat to near the viewport before downloading it', () => {
    const img = renderImg(
      React.createElement(EventDecorationOverlay, {
        decoration: { type: 'hat', event: 'birthday2026', url: 'hat-url' },
      })
    );
    expect(img?.getAttribute('loading')).toBe('lazy');
  });

  it('waits for an avatar hat to near the viewport before downloading it', () => {
    const img = renderImg(
      React.createElement(AvatarHat, {
        hat: { url: 'hat-url' } as React.ComponentProps<typeof AvatarHat>['hat'],
        size: 40,
      })
    );
    expect(img?.getAttribute('loading')).toBe('lazy');
  });
});
