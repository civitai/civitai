// @vitest-environment happy-dom
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import type { act as actType } from 'react-dom/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as TrpcModule from '~/utils/trpc';

const act = (React as unknown as { act: typeof actType }).act;

// The header search box, every feed (through `useSearchRefusal`) and every profanity check read the
// moderator benign lists. Most page views never have any text to judge, so the list must only be
// REQUESTED when there is some. "Requests" = the query is enabled (React Query's default is true).

type QueryOpts = { enabled?: boolean } | undefined;
const { useQuery } = vi.hoisted(() => ({
  useQuery: vi.fn((...args: [unknown, QueryOpts]) => {
    void args;
    return { data: undefined, isFetched: false };
  }),
}));
vi.mock('~/utils/trpc', async (importOriginal) => {
  const { makeTrpcProxy } = await import('../../../test/trpcProxyStub');
  return {
    ...(await importOriginal<typeof TrpcModule>()),
    trpc: makeTrpcProxy({ 'system.getBenignPhrases': { useQuery } }),
  };
});
vi.mock('~/providers/BrowsingSettingsAddonsProvider', () => ({
  useBrowsingSettingsAddons: () => ({ settings: { disablePoi: false } }),
}));
vi.mock('~/hooks/useDomainColor', () => ({ useDomainColor: () => 'green' }));
vi.mock('~/components/TrackView/track.utils', () => ({
  useTrackEvent: () => ({ trackAction: () => Promise.resolve() }),
}));
vi.mock('~/components/Search/site-search-transport', () => ({
  isSiteSearchProxyEnabled: () => false,
}));

import { useBenignPhrases } from '~/hooks/useBenignPhrases';
import { useCheckProfanity } from '~/hooks/useCheckProfanity';
import { useSearchRefusal } from '~/components/Search/useSearchRefusal';

function requested(hook: () => unknown): boolean {
  useQuery.mockClear();
  function Probe() {
    hook();
    return null;
  }
  act(() => {
    createRoot(document.createElement('div')).render(React.createElement(Probe));
  });
  expect(useQuery).toHaveBeenCalled();
  // Every observer of the key in this render must agree; any enabled one sends the request.
  return useQuery.mock.calls.some(([, opts]) => opts?.enabled ?? true);
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

describe('useBenignPhrases request gate', () => {
  it('requests by default (unchanged for callers that pass nothing)', () => {
    expect(requested(() => useBenignPhrases())).toBe(true);
  });

  it('does not request when disabled', () => {
    expect(requested(() => useBenignPhrases({ enabled: false }))).toBe(false);
  });
});

describe('useCheckProfanity', () => {
  it.each(['', '   '])('does not request the lists for blank text %j', (text) => {
    expect(requested(() => useCheckProfanity(text))).toBe(false);
  });

  it('requests them when there is text to check', () => {
    expect(requested(() => useCheckProfanity('a title'))).toBe(true);
  });

  it('does not request them when the check itself is disabled', () => {
    expect(requested(() => useCheckProfanity('a title', { enabled: false }))).toBe(false);
  });
});

describe('useSearchRefusal', () => {
  it.each([undefined, ''])('does not request the lists for a feed with no query (%j)', (text) => {
    expect(requested(() => useSearchRefusal(text, 'models_semantic', 'semantic'))).toBe(false);
  });

  it('requests them when there is a query to judge', () => {
    expect(requested(() => useSearchRefusal('cats', 'models_semantic', 'semantic'))).toBe(true);
  });
});
