// @vitest-environment happy-dom
import { MantineProvider } from '@mantine/core';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import type { act as actType } from 'react-dom/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Trpc from '~/utils/trpc';
import type * as OpenHook from '../useMysteryBoxOpen';
import { makeTrpcProxy } from '../../../../test/trpcProxyStub';

const act = (React as unknown as { act: typeof actType }).act;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { state } = vi.hoisted(() => ({
  state: {
    forEvent: vi.fn(),
    held: vi.fn(),
    shop: vi.fn(),
    openHeld: vi.fn(),
    openAll: vi.fn(),
    results: [] as unknown[],
    views: [] as unknown[],
    phase: 'idle' as string,
  },
}));

vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof Trpc>()),
  trpc: makeTrpcProxy({
    'mysteryBox.getForEvent': {
      useQuery: (input: unknown, opts?: { enabled?: boolean }) => {
        state.forEvent(input, opts);
        return { data: opts?.enabled === false ? undefined : state.views, isLoading: false };
      },
    },
    'mysteryBox.getHeld': {
      useQuery: (input: unknown, opts?: { enabled?: boolean }) => {
        state.held(input, opts);
        return { data: opts?.enabled === false ? undefined : state.views, isLoading: false };
      },
    },
    'cosmeticShop.getShop': {
      useQuery: (input: unknown, opts?: { enabled?: boolean }) => {
        state.shop(input, opts);
        return { data: [], isLoading: false };
      },
    },
  }),
}));
vi.mock('../useMysteryBoxOpen', async (importOriginal) => ({
  ...(await importOriginal<typeof OpenHook>()),
  useMysteryBoxOpen: () => ({
    phase: state.phase,
    result:
      // As the real hook: the result is set before the show starts.
      state.phase === 'shaking' || state.phase === 'glowing' || state.phase === 'revealed'
        ? {
            boxItemId: '502',
            boxDefinitionId: 9,
            boxVersion: 3,
            tierId: 7,
            contentId: 2,
            rewardDefinitionId: 102,
            rewardType: 'cosmetic',
            cosmeticId: 1002,
            odds: { tierWeight: 1, eligibleWeight: 1, tierPoolSize: 2 },
            replayed: false,
          }
        : undefined,
    results: state.results,
    busy: false,
    buyAndOpen: vi.fn(),
    openHeld: state.openHeld,
    openAll: state.openAll,
    reset: vi.fn(),
  }),
}));
vi.mock('~/components/Dialog/DialogProvider', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useDialogContext: () => ({ opened: true, onClose: vi.fn(), zIndex: 200 }),
}));
vi.mock('~/components/Buzz/useAvailableBuzz', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useAvailableBuzz: () => ['yellow'],
}));
vi.mock('~/components/Buzz/BuzzTransactionButton', () => ({
  BuzzTransactionButton: () => null,
}));
vi.mock('~/components/EdgeMedia/EdgeMedia', async () => {
  const { edgeMediaOptions, resolveEdgeImageUrl } = await import('~/client-utils/edge-url');
  return {
    // Only as faithful as this mock: the real EdgeMedia passes more options than width.
    // The URL EdgeImage would put on the <img>, built from the width the caller passed.
    EdgeMedia: ({
      src,
      width,
      loading,
      onError,
    }: {
      src: string;
      width?: number;
      loading?: 'lazy' | 'eager';
      onError?: () => void;
    }) =>
      React.createElement('img', {
        'data-src': src,
        src: resolveEdgeImageUrl(src, edgeMediaOptions({ width })).url,
        loading,
        onError,
      }),
  };
});
const { reportError } = vi.hoisted(() => ({ reportError: vi.fn() }));
vi.mock('~/utils/application-error', () => ({ reportApplicationError: reportError }));
vi.mock('~/hooks/useIsMobile', () => ({ useIsMobile: () => false }));

import { HatArt } from '~/components/Events/ScoredEvent/HatArt';
import MysteryBoxModal from '../MysteryBoxModal';
import type { HeldMysteryBox, MysteryBoxSource } from '../mystery-box.utils';

const view = (overrides: Partial<HeldMysteryBox> = {}): HeldMysteryBox => ({
  boxDefinitionId: 9,
  name: 'Box',
  description: null,
  version: 3,
  team: undefined,
  art: null,
  listing: null,
  packListing: null,
  tiers: [{ id: 7, key: 'common', name: 'Common', color: null, weight: 1, sortOrder: 0 }],
  contents: [
    { contentId: 1, tierId: 7, cosmeticId: 1001, name: 'A', url: null, fit: null, left: true },
    { contentId: 2, tierId: 7, cosmeticId: 1002, name: 'B', url: null, fit: null, left: false },
  ],
  heldBoxItemIds: ['501', '502'],
  event: null,
  heldItems: [
    { id: '501', acquiredAt: new Date(2026, 10, 1) },
    { id: '502', acquiredAt: new Date(2026, 10, 2) },
  ],
  ...overrides,
});

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const render = async (source: MysteryBoxSource, props: Record<string, unknown> = {}) => {
  await act(async () =>
    root.render(
      React.createElement(
        MantineProvider,
        null,
        React.createElement(MysteryBoxModal, {
          source,
          boxDefinitionId: 9,
          color: '#000',
          ...props,
        })
      )
    )
  );
};
const placeButton = () => document.body.querySelector('[data-testid="box-place"]');

beforeEach(() => {
  for (const spy of [state.forEvent, state.held, state.shop, state.openHeld, state.openAll])
    spy.mockReset();
  state.results = [];
  state.views = [view()];
  state.phase = 'idle';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe('MysteryBoxModal opened from the Inventory', () => {
  it("reads the Inventory's boxes, not an event's", async () => {
    await render({ inventory: true });

    expect(state.held.mock.calls.at(-1)?.[1]).toEqual({ enabled: true });
    expect(state.forEvent.mock.calls.at(-1)?.[1]).toEqual({ enabled: false });
    expect(document.body.textContent).toContain('Box');
  });

  it('opens nothing on its own when only shown', async () => {
    await render({ inventory: true }, { boxItemId: '502' });

    expect(state.openHeld).not.toHaveBeenCalled();
  });

  it('opens every held box from Open all', async () => {
    await render({ inventory: true });
    const button = document.body.querySelector<HTMLButtonElement>('[data-testid="box-open-all"]');
    expect(button?.textContent).toBe('Open all (2 held)');
    await act(async () => button!.click());

    expect(state.openAll).toHaveBeenCalledTimes(1);
    expect(state.openAll.mock.calls[0][0].heldBoxItemIds).toEqual(['501', '502']);
  });

  it('reveals an open-all as one tile per box, rarest first', async () => {
    const tiers = [
      { id: 7, key: 'common', name: 'Common', color: null, weight: 3, sortOrder: 0 },
      { id: 8, key: 'epic', name: 'Epic', color: null, weight: 1, sortOrder: 2 },
    ];
    state.views = [view({ tiers })];
    const pull = (boxItemId: string, tierId: number) => ({
      boxItemId,
      boxDefinitionId: 9,
      boxVersion: 3,
      tierId,
      contentId: 2,
      rewardDefinitionId: 102,
      rewardType: 'cosmetic',
      cosmeticId: 1002,
      odds: { tierWeight: 1, eligibleWeight: 1, tierPoolSize: 2 },
      replayed: false,
    });
    state.results = [pull('501', 7), pull('502', 8), pull('503', 7)];
    state.phase = 'revealed';
    await render({ inventory: true });

    const tiles = [...document.body.querySelectorAll('[data-testid="box-grid-tile"]')];
    expect(tiles.map((t) => t.getAttribute('data-tier'))).toEqual(['Epic', 'Common', 'Common']);
  });

  it('opens the box the viewer picked', async () => {
    await render({ inventory: true }, { start: 'open', boxItemId: '502' });

    expect(state.openHeld).toHaveBeenCalledTimes(1);
    expect(state.openHeld.mock.calls[0][1]).toBe('502');
  });

  it('asks no shelf for a box with no event, and offers no post to put its reward on', async () => {
    state.phase = 'revealed';
    await render({ inventory: true });

    expect(state.shop.mock.calls.at(-1)?.[1]).toEqual({ enabled: false });
    expect(document.body.querySelector('[data-testid="box-stage"]')).not.toBeNull();
    expect(placeButton()).toBeNull();
  });

  it("asks the event's shelf, and offers the post, for an event box", async () => {
    state.views = [view({ event: 'birthday2026', team: 'Blue' })];
    state.phase = 'revealed';
    await render({ inventory: true });

    expect(state.shop.mock.calls.at(-1)).toEqual([{ event: 'birthday2026' }, { enabled: true }]);
    expect(placeButton()).not.toBeNull();
  });
});

describe('MysteryBoxModal opened from an event page', () => {
  it("reads the event's boxes, not the Inventory's", async () => {
    await render({ event: 'birthday2026' });

    expect(state.forEvent.mock.calls.at(-1)).toEqual([
      { event: 'birthday2026' },
      { enabled: true },
    ]);
    expect(state.held.mock.calls.at(-1)?.[1]).toEqual({ enabled: false });
  });
});

describe('MysteryBoxModal reward art', () => {
  const withArt = () => {
    state.views = [
      view({
        contents: [
          {
            contentId: 2,
            tierId: 7,
            cosmeticId: 1002,
            name: 'B',
            url: 'abc-uuid',
            fit: null,
            left: false,
          },
        ],
      }),
    ];
  };
  const preloaded: string[] = [];
  const RealImage = globalThis.Image;
  beforeEach(() => {
    preloaded.length = 0;
    reportError.mockReset();
    globalThis.Image = class {
      set src(v: string) {
        preloaded.push(v);
      }
    } as unknown as typeof Image;
  });
  afterEach(() => {
    globalThis.Image = RealImage;
  });
  const revealImg = () =>
    document.body.querySelector<HTMLImageElement>('[data-testid="box-stage"] img[data-src]');

  it('loads the revealed hat eagerly, not on scroll-in', async () => {
    withArt();
    state.phase = 'revealed';
    await render({ inventory: true });

    expect(revealImg()?.getAttribute('loading')).toBe('eager');
  });

  it('fetches the hat as soon as the result is in, with the URL the reveal will ask for', async () => {
    withArt();
    state.phase = 'shaking';
    await render({ inventory: true });
    expect(preloaded).toHaveLength(1);

    state.phase = 'glowing';
    await render({ inventory: true });
    expect(preloaded).toHaveLength(1);

    state.phase = 'revealed';
    await render({ inventory: true });
    expect(preloaded).toHaveLength(1);
    expect(preloaded[0]).toBe(revealImg()?.getAttribute('src'));
  });

  it('reports a hat that fails to load, with its id and url only', async () => {
    withArt();
    state.phase = 'revealed';
    await render({ inventory: true });
    await act(async () => {
      revealImg()?.dispatchEvent(new Event('error'));
    });

    expect(reportError).toHaveBeenCalledTimes(1);
    const [, ctx] = reportError.mock.calls[0];
    expect(ctx).toEqual({
      name: 'mystery-box-reveal-art',
      message: 'cosmeticId=1002 url=abc-uuid',
    });
  });

  it('leaves every other HatArt caller lazy', async () => {
    await act(async () => root.render(React.createElement(HatArt, { url: 'abc-uuid' })));

    expect(container.querySelector('img')?.getAttribute('loading')).toBe('lazy');
  });
});
