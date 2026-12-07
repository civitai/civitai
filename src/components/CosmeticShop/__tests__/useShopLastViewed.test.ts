// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as TrpcModule from '~/utils/trpc';

/**
 * The shop marks an item NEW when it was added after the viewer's `cosmeticStoreLastViewed`. The
 * shop page then moves that value to now, and the settings mutation writes it into the shared
 * cache before the server answers. The tag has to survive the rest of that visit and be gone on
 * the next one.
 */
const state = vi.hoisted(() => ({
  settings: { cosmeticStoreLastViewed: null } as { cosmeticStoreLastViewed: Date | null },
  listeners: new Set<() => void>(),
}));
const notify = () => state.listeners.forEach((l) => l());

vi.mock('~/hooks/useCurrentUser', () => ({ useCurrentUser: () => ({ id: 1 }) }));
vi.mock('~/utils/trpc', async (importOriginal) => {
  const react = await import('react');
  return {
    ...(await importOriginal<typeof TrpcModule>()),
    // eslint-disable-next-line local-rules/no-hand-enumerated-trpc-mock -- the hook reads one settings query and writes one mutation; the stub keeps the cache the real optimistic write targets
    trpc: {
      useUtils: () => ({
        user: {
          getSettings: {
            getData: () => state.settings,
            setData: (
              _: unknown,
              update: (old: typeof state.settings) => typeof state.settings
            ) => {
              state.settings = update(state.settings);
              notify();
            },
          },
        },
      }),
      user: {
        getSettings: {
          useQuery: () => {
            react.useSyncExternalStore(
              (cb) => {
                state.listeners.add(cb);
                return () => state.listeners.delete(cb);
              },
              () => state.settings
            );
            return { data: state.settings, isLoading: false, isFetched: true };
          },
        },
        setSettings: {
          useMutation: (opts: { onMutate: (d: unknown) => Promise<unknown> }) => {
            const [done, setDone] = react.useState(false);
            return {
              mutate: (data: unknown) => {
                void opts.onMutate(data);
                setDone(true);
              },
              isPending: false,
              isSuccess: done,
            };
          },
        },
      },
    },
  };
});

import { useShopLastViewed } from '~/components/CosmeticShop/cosmetic-shop.util';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const OLD = new Date('2026-12-01T00:00:00Z');
const roots: Root[] = [];
const seen = new Map<string, unknown>();
let recordVisit: (() => void) | undefined;

function mount(id: string, options?: { startsVisit: boolean }) {
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  function Probe() {
    const { lastViewed, updateLastViewed } = useShopLastViewed(options);
    seen.set(id, lastViewed);
    if (options?.startsVisit) recordVisit = updateLastViewed;
    return null;
  }
  act(() => root.render(createElement(Probe)));
  return root;
}

beforeEach(() => {
  state.settings = { cosmeticStoreLastViewed: OLD };
  seen.clear();
});
afterEach(() => {
  act(() => roots.splice(0).forEach((r) => r.unmount()));
});

describe('useShopLastViewed', () => {
  it('keeps the previous value for the whole visit, for items that mount after the write too', () => {
    mount('page', { startsVisit: true });
    mount('early');
    act(() => {
      void recordVisit?.();
    });

    expect(state.settings.cosmeticStoreLastViewed).not.toEqual(OLD); // the stored value did move
    expect(seen.get('page')).toEqual(OLD);
    expect(seen.get('early')).toEqual(OLD);
    mount('late');
    expect(seen.get('late')).toEqual(OLD);
  });

  it('shows the moved value on the next visit', () => {
    const first = mount('page', { startsVisit: true });
    act(() => {
      void recordVisit?.();
    });
    act(() => first.unmount());

    mount('page2', { startsVisit: true });
    mount('item');
    expect(seen.get('item')).toEqual(state.settings.cosmeticStoreLastViewed);
    expect(seen.get('item')).not.toEqual(OLD);
  });
});
