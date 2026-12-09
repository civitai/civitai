// @vitest-environment happy-dom
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { act as actType } from 'react-dom/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const act = (React as unknown as { act: typeof actType }).act;

// The per-client jitter, pinned so the test knows when the debounced refresh fires.
const DELAY_MS = 45_000;

const { worker, utils } = vi.hoisted(() => ({
  worker: {
    onStateChange: undefined as undefined | ((args: { state: string }) => void),
  },
  utils: {
    buzz: { getBuzzAccount: { invalidate: vi.fn() } },
    system: { getSiteStatus: { invalidate: vi.fn() } },
    orchestrator: { queryGeneratedImages: { invalidate: vi.fn() } },
  },
}));

vi.mock('~/utils/signals/useSignalsWorker', () => ({
  useSignalsWorker: (options: { onStateChange: (args: { state: string }) => void }) => {
    worker.onStateChange = options.onStateChange;
    return null;
  },
}));
vi.mock('~/utils/trpc', () => ({ trpc: { useUtils: () => utils } }));
vi.mock('~/utils/number-helpers', () => ({ getRandomInt: () => DELAY_MS }));
vi.mock('~/components/Signals/signals-debug', () => ({
  createSignalsDebug: () => ({ unwatch: () => undefined, rebindWatchers: () => undefined }),
}));

import { SignalProvider } from '~/components/Signals/SignalsProvider';

let visibility: DocumentVisibilityState = 'visible';
let container: HTMLDivElement;
let root: Root;

function setVisibility(next: DocumentVisibilityState) {
  visibility = next;
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

function state(next: string) {
  act(() => worker.onStateChange?.({ state: next }));
}

/** A reconnect after a disconnect of `downMs`. */
function reconnect(downMs: number) {
  state('reconnecting');
  vi.advanceTimersByTime(downMs);
  state('connected');
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => visibility,
  });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(React.createElement(SignalProvider, null, null)));
  // The first connect is not a reconnect and must refresh nothing.
  state('connected');
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('SignalProvider reconnect refresh', () => {
  it('refreshes the balance and site status after the jitter in a visible tab', () => {
    reconnect(1_000);
    vi.advanceTimersByTime(DELAY_MS - 1);
    expect(utils.buzz.getBuzzAccount.invalidate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(utils.buzz.getBuzzAccount.invalidate).toHaveBeenCalledTimes(1);
    expect(utils.system.getSiteStatus.invalidate).toHaveBeenCalledTimes(1);
  });

  it('holds the refresh in a hidden tab until it is visible again', () => {
    setVisibility('hidden');
    reconnect(1_000);
    vi.advanceTimersByTime(10 * DELAY_MS);
    expect(utils.buzz.getBuzzAccount.invalidate).not.toHaveBeenCalled();
    expect(utils.system.getSiteStatus.invalidate).not.toHaveBeenCalled();

    setVisibility('visible');
    expect(utils.buzz.getBuzzAccount.invalidate).toHaveBeenCalledTimes(1);
    expect(utils.system.getSiteStatus.invalidate).toHaveBeenCalledTimes(1);
  });

  it('refreshes once on return however many reconnects the hidden tab saw', () => {
    setVisibility('hidden');
    for (let i = 0; i < 5; i++) {
      reconnect(1_000);
      vi.advanceTimersByTime(2 * DELAY_MS);
    }
    expect(utils.buzz.getBuzzAccount.invalidate).not.toHaveBeenCalled();

    setVisibility('visible');
    setVisibility('hidden');
    setVisibility('visible');
    expect(utils.buzz.getBuzzAccount.invalidate).toHaveBeenCalledTimes(1);
  });

  it('still refreshes on return when the tab was hidden only after the reconnect', () => {
    reconnect(1_000);
    setVisibility('hidden');
    vi.advanceTimersByTime(DELAY_MS);
    expect(utils.buzz.getBuzzAccount.invalidate).not.toHaveBeenCalled();
    setVisibility('visible');
    expect(utils.buzz.getBuzzAccount.invalidate).toHaveBeenCalledTimes(1);
  });

  it('leaves the generation-queue refetch after a long disconnect as it was, hidden or not', () => {
    setVisibility('hidden');
    reconnect(15_000);
    vi.advanceTimersByTime(DELAY_MS);
    expect(utils.orchestrator.queryGeneratedImages.invalidate).toHaveBeenCalledTimes(1);
    expect(utils.buzz.getBuzzAccount.invalidate).not.toHaveBeenCalled();
  });

  it('drops a held refresh when the provider unmounts', () => {
    setVisibility('hidden');
    reconnect(1_000);
    vi.advanceTimersByTime(DELAY_MS);
    act(() => root.unmount());
    root = createRoot(container);
    setVisibility('visible');
    expect(utils.buzz.getBuzzAccount.invalidate).not.toHaveBeenCalled();
  });
});
