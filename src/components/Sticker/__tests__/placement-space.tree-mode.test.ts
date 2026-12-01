// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as TrpcModule from '~/utils/trpc';
import { makeTrpcProxy } from '../../../../test/trpcProxyStub';

/**
 * Tree Farm trees skip the placement-space and free-standing reads and show a priceless space.
 * Every other image must keep making both requests with `enabled` on and return the server's answer
 * untouched: the sticker tray, bar and draft layer all read through these two hooks.
 */
const recorded = vi.hoisted(() => {
  const calls: { proc: string; input: unknown; enabled: unknown }[] = [];
  const space = { mode: 'review', price: 25, settings: { maxScale: 0.3 }, freeSlotsRemaining: 2 };
  const standing = { remaining: 3, usedHere: false };
  const make = (proc: string, data: unknown) => (input: unknown, opts?: { enabled?: boolean }) => {
    calls.push({ proc, input, enabled: opts?.enabled });
    return { data: opts?.enabled === false ? undefined : data, isLoading: false };
  };
  return {
    calls,
    space,
    standing,
    getSpace: make('getSpace', space),
    getFreeStanding: make('getFreeStanding', standing),
  };
});

vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof TrpcModule>()),
  trpc: makeTrpcProxy({
    'placement.getSpace': { useQuery: recorded.getSpace },
    'placement.getFreeStanding': { useQuery: recorded.getFreeStanding },
  }),
}));

import { useTreeFarmImagesStore } from '~/components/Events/TreeFarm/tree-farm.store';
import { freeOfferFor } from '~/components/Sticker/free-offer';
import {
  useFreePlacementStanding,
  useImagePlacementSpace,
} from '~/components/Sticker/placement.util';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function read(imageId: number) {
  const out = {} as {
    space: ReturnType<typeof useImagePlacementSpace>['space'];
    standing: ReturnType<typeof useFreePlacementStanding>['standing'];
  };
  function Probe() {
    out.space = useImagePlacementSpace(imageId).space;
    out.standing = useFreePlacementStanding(imageId).standing;
    return null;
  }
  const root = createRoot(document.createElement('div'));
  act(() => root.render(createElement(Probe)));
  act(() => root.unmount());
  return out;
}

beforeEach(() => {
  recorded.calls.length = 0;
  useTreeFarmImagesStore.setState({ ids: new Set<number>() });
});

describe('placement space hooks', () => {
  it('leaves an ordinary image on the server path: both requests on, answers untouched', () => {
    const { space, standing } = read(42);
    expect(recorded.calls.map((c) => [c.proc, c.enabled])).toEqual([
      ['getSpace', true],
      ['getFreeStanding', true],
    ]);
    expect(space).toBe(recorded.space);
    expect(standing).toBe(recorded.standing);
    expect(freeOfferFor(space, standing)).toEqual({ instant: false });
  });

  it('answers a marked tree locally: no price, no free offer, both requests off', () => {
    useTreeFarmImagesStore.getState().mark(7);
    const { space, standing } = read(7);
    expect(recorded.calls.every((c) => c.enabled === false)).toBe(true);
    expect(space).toMatchObject({ mode: 'auto', price: 0 });
    expect(freeOfferFor(space, standing)).toBeNull();
  });

  it('marking one image does not change another', () => {
    useTreeFarmImagesStore.getState().mark(7);
    expect(read(8).space).toBe(recorded.space);
  });
});
