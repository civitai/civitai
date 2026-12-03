// @vitest-environment happy-dom
import { MantineProvider } from '@mantine/core';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import type { act as actType } from 'react-dom/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Trpc from '~/utils/trpc';
import { makeTrpcProxy } from '../../../../../test/trpcProxyStub';

/** The event shop's box banner: what it offers a viewer, and that it needs no /shop listing. */

const act = (React as unknown as { act: typeof actType }).act;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { state } = vi.hoisted(() => ({
  state: {
    views: [] as unknown[],
    catalog: [] as unknown[],
    user: null as { id: number } | null,
    trigger: vi.fn(),
  },
}));

vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof Trpc>()),
  trpc: makeTrpcProxy({
    'mysteryBox.getForEvent': { useQuery: () => ({ data: state.views }) },
    'mysteryBox.getCatalogForEvent': {
      useQuery: (_: unknown, opts?: { enabled?: boolean }) => ({
        data: opts?.enabled === false ? undefined : state.catalog,
      }),
    },
  }),
}));
vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useOptionalFeatureFlags: () => ({ mysteryBox: true }),
}));
vi.mock('~/components/MysteryBox/useMysteryBoxesShown', () => ({
  useMysteryBoxesShown: () => true,
}));
vi.mock('~/hooks/useCurrentUser', () => ({ useCurrentUser: () => state.user }));
vi.mock('~/components/LoginRedirect/LoginRedirect', () => ({
  LoginRedirect: ({ children }: { children: React.ReactElement }) => children,
}));
vi.mock('~/components/NextLink/NextLink', () => ({
  NextLink: React.forwardRef<HTMLAnchorElement, { href: string }>(function NextLink(props, ref) {
    return React.createElement('a', { ...props, ref });
  }),
}));
vi.mock('~/components/Dialog/dialogStore', () => ({ dialogStore: { trigger: state.trigger } }));
vi.mock('~/components/MysteryBox/MysteryBoxModal', () => ({
  default: function MysteryBoxModal() {
    return null;
  },
}));
vi.mock('~/components/Buzz/BuzzTransactionButton', () => ({
  BuzzTransactionButton: ({
    label,
    onPerformTransaction,
    ...rest
  }: {
    label: string;
    onPerformTransaction: () => void;
    'data-testid'?: string;
  }) =>
    React.createElement(
      'button',
      { onClick: onPerformTransaction, 'data-testid': rest['data-testid'] },
      label
    ),
}));
vi.mock('~/components/Buzz/useAvailableBuzz', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useAvailableBuzz: () => ['yellow'],
}));
vi.mock('~/components/EdgeMedia/EdgeMedia', () => ({
  EdgeMedia: ({ src }: { src: string }) => React.createElement('img', { 'data-src': src }),
}));

import { EventShop } from '../EventShop';

const tier = { id: 7, key: 'common', name: 'Common', color: null, weight: 1, sortOrder: 0 };
const content = (contentId: number) => ({
  contentId,
  tierId: 7,
  cosmeticId: 1000 + contentId,
  name: `Ornament ${contentId}`,
  url: null,
  fit: null,
  left: true,
});
const view = (overrides: Record<string, unknown> = {}) => ({
  boxDefinitionId: 3318,
  name: 'Tree Farm Mystery Box',
  description: null,
  version: 1,
  team: null,
  art: null,
  listing: { shopItemId: 1, title: 'x', unitAmount: 500, availableTo: null, dailyBlue: null },
  packListing: { shopItemId: 2, unitAmount: 4500, size: 10, guaranteedTierIds: [7] },
  tiers: [tier],
  contents: Array.from({ length: 12 }, (_, i) => content(i + 1)),
  heldBoxItemIds: [],
  ...overrides,
});

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const render = async () => {
  await act(async () =>
    root.render(
      React.createElement(
        MantineProvider,
        null,
        React.createElement(EventShop, { event: 'treefarm2026', color: 'red', subtitle: () => 's' })
      )
    )
  );
};
const byTestId = (id: string) =>
  container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const lastStart = () =>
  (state.trigger.mock.calls.at(-1)?.[0] as { props: { start?: string } }).props.start;

beforeEach(() => {
  state.views = [];
  state.catalog = [];
  state.user = null;
  state.trigger.mockClear();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('the event shop banner', () => {
  it('offers Look inside, buy one and buy ten in one banner, each opening the box modal', async () => {
    state.user = { id: 5 };
    state.views = [view()];
    await render();

    expect(container.querySelectorAll('[data-testid="event-mystery-box-banner"]')).toHaveLength(1);
    expect(byTestId('event-box-buy')?.textContent).toBe('Buy 1×');
    expect(byTestId('event-box-buy-pack')?.textContent).toBe('Buy 10×');
    await act(async () => byTestId('event-box-buy-pack')!.click());
    expect(lastStart()).toBe('buyPack');
    await act(async () => byTestId('event-box-look-inside')!.click());
    expect(lastStart()).toBeUndefined();
  });

  it('shows no ten-box button when the box has no pack', async () => {
    state.user = { id: 5 };
    state.views = [view({ packListing: null })];
    await render();
    expect(byTestId('event-box-buy')).not.toBeNull();
    expect(byTestId('event-box-buy-pack')).toBeNull();
  });

  it('falls back to the catalog card for a viewer with no box view, and never tells a signed-in one to join a team', async () => {
    state.user = { id: 5 };
    state.catalog = [
      {
        boxDefinitionId: 3318,
        name: 'Tree Farm Mystery Box',
        description: null,
        unitAmount: 500,
        pack: null,
        tiers: [tier],
        contents: [{ contentId: 1, tierId: 7, team: null }],
        teams: [],
      },
    ];
    await render();
    expect(byTestId('mystery-box-catalog-card')).not.toBeNull();
    expect(byTestId('event-mystery-box-banner')).toBeNull();
    expect(container.textContent).not.toContain('Join a team');
  });
});
