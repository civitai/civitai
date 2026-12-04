import { describe, expect, test, vi } from 'vitest';
import { SignalMessages } from '~/server/common/enums';
import type * as TrpcModule from '~/utils/trpc';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../../test/component-setup';

const { handlers, getMineInvalidate } = vi.hoisted(() => ({
  handlers: new Map<string, (raw: unknown) => void>(),
  getMineInvalidate: vi.fn(() => Promise.resolve()),
}));

// The signal hub is the process boundary: capture the handlers and drive them.
vi.mock('~/components/Signals/SignalsProvider', () => ({
  useSignalTopic: () => undefined,
  useSignalConnection: (message: string, handler: (raw: unknown) => void) =>
    handlers.set(message, handler),
}));
vi.mock('~/hooks/useCurrentUser', () => ({ useCurrentUser: () => ({ id: 7 }) }));
vi.mock('~/utils/trpc', async (importOriginal) => {
  const actual = await importOriginal<typeof TrpcModule>();
  const utils = {
    treeFarm: {
      getMine: { invalidate: getMineInvalidate },
      getLine: { invalidate: () => Promise.resolve() },
    },
  };
  return {
    ...actual,
    trpc: new Proxy(actual.trpc, {
      get: (target, key) =>
        key === 'useUtils' ? () => utils : (target as Record<string | symbol, unknown>)[key],
    }),
  };
});

const { useTreeFarmLive } = await import('~/components/Events/TreeFarm/tree-farm-live');

function Live() {
  useTreeFarmLive({ topic: 'tree-farm:treefarm2026:line' });
  return null;
}

const hung = (placerId: number) => ({
  event: 'treefarm2026',
  treeId: 1,
  ornaments: 5,
  full: false,
  shipsAt: null,
  placement: {
    id: 100,
    imageId: 10,
    placerId,
    ownerId: 2,
    status: 'approved',
    amount: 0,
    free: true,
    placedAt: '2026-12-10T00:00:00.000Z',
    data: { cosmeticId: 3, x: 0.5, y: 0.5, scale: 0.1, rotation: 0, flip: false, opacity: 1 },
    isPending: false,
    hasComment: false,
  },
});

describe('useTreeFarmLive and the viewer’s own hangs', () => {
  // Two tabs, one player: the tab that hung the ornament refreshes its own
  // "ready to hang" list; the other only hears the signal.
  test('a hang by the viewer refreshes their ornaments; anyone else’s does not', async () => {
    renderWithProviders(<Live />);
    await vi.waitFor(() => expect(handlers.has(SignalMessages.TreeFarmHung)).toBe(true));
    const onHung = handlers.get(SignalMessages.TreeFarmHung)!;

    onHung(hung(8));
    expect(getMineInvalidate).not.toHaveBeenCalled();

    onHung(hung(7));
    expect(getMineInvalidate).toHaveBeenCalledTimes(1);
  });
});
