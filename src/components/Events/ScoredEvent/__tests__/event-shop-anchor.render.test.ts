// @vitest-environment happy-dom
import { MantineProvider } from '@mantine/core';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import type { act as actType } from 'react-dom/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Trpc from '~/utils/trpc';
import { makeTrpcProxy } from '../../../../../test/trpcProxyStub';

/** A `/events/<slug>#shop` link lands on the shop, which renders only after the page's access check. */

const act = (React as unknown as { act: typeof actType }).act;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof Trpc>()),
  trpc: makeTrpcProxy({}),
}));
vi.mock('~/components/NextLink/NextLink', () => ({
  NextLink: React.forwardRef<HTMLAnchorElement, { href: string }>(function NextLink(props, ref) {
    return React.createElement('a', { ...props, ref });
  }),
}));

import { EventShop } from '~/components/Events/ScoredEvent/EventShop';

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const scrolledTo: string[] = [];

const renderShop = () =>
  act(async () =>
    root.render(
      React.createElement(
        MantineProvider,
        null,
        React.createElement(EventShop, {
          event: 'treefarm2026',
          id: 'shop',
          color: 'red',
          subtitle: () => '',
        })
      )
    )
  );

beforeEach(() => {
  scrolledTo.length = 0;
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolledTo.push(this.id);
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  window.history.replaceState(null, '', '/');
});

describe('the event shop anchor', () => {
  it('scrolls to the shop when the URL names it', async () => {
    window.history.replaceState(null, '', '/events/treefarm2026#shop');
    await renderShop();
    expect(container.querySelector('section')?.id).toBe('shop');
    expect(scrolledTo).toEqual(['shop']);
  });

  it('leaves the scroll alone for any other hash', async () => {
    window.history.replaceState(null, '', '/events/treefarm2026#shipped-trees');
    await renderShop();
    expect(scrolledTo).toEqual([]);
  });
});
