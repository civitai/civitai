import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { renderWithProviders } from '../../../test/component-setup';
import { advanceBy, advanceUntil } from '../../../test/fakeTimeouts';
import { ScriptedTrpcNetwork, scriptedError } from '../../../test/scriptedTrpcNetwork';
import type * as NotificationsMod from '~/utils/notifications';

/**
 * feed-go sheds /models next-page requests with a 503 under load. The feed must back off between
 * attempts and toast once per failure streak, not retry every 0.5s with a toast each time.
 */

const mocks = vi.hoisted(() => ({ toast: vi.fn() }));
const hidden = vi.hoisted(() => ({
  hiddenUsers: new Map(),
  blockRelations: new Map(),
  hiddenTags: new Map(),
  hiddenModels: new Map(),
  hiddenModel3Ds: new Map(),
  hiddenImages: new Map(),
  moderatedHiddenImages: new Map(),
  hiddenLoading: false,
  moderatedTags: [],
  systemHiddenTags: new Map(),
}));

vi.mock('~/utils/notifications', async (importOriginal) => ({
  ...(await importOriginal<typeof NotificationsMod>()),
  showErrorNotification: mocks.toast,
}));

vi.mock('~/components/HiddenPreferences/HiddenPreferencesProvider', async (o) => ({
  ...(await o<object>()),
  useHiddenPreferencesContext: () => hidden,
}));

const { InViewLoader } = await import('~/components/InView/InViewLoader');
const { useQueryModels } = await import('~/components/Model/model.utils');

function Feed() {
  const { fetchNextPage, hasNextPage, isFetching } = useQueryModels({});
  return hasNextPage ? (
    <InViewLoader loadFn={fetchNextPage} loadCondition={!isFetching}>
      <div>loading more</div>
    </InViewLoader>
  ) : null;
}

let attempts: number[];
let shedsLeft: number;

function answer(_path: string, input: unknown) {
  const cursor = (input as { cursor?: unknown } | undefined)?.cursor;
  if (cursor == null) return { items: [], nextCursor: 2 };
  attempts.push(Date.now());
  if (shedsLeft-- > 0) return scriptedError('SERVICE_UNAVAILABLE', 'Service Unavailable');
  return { items: [], nextCursor: undefined };
}

beforeEach(() => {
  attempts = [];
  mocks.toast.mockClear();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('a shed (503) next page in the models feed', () => {
  test('retries back off exponentially and the failure streak toasts once', async () => {
    shedsLeft = Infinity;
    await renderWithProviders(
      <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
        <Feed />
      </ScriptedTrpcNetwork>
    );
    // Initial 1.5s load gate, then the first attempt; back-off waits 1s, 2s, 4s before attempts 2-4.
    await advanceUntil(() => expect(attempts.length).toBe(1), 5000);
    await advanceBy(7500);
    // A 0.5s retry loop would have made ~16 attempts in that window.
    expect(attempts.length).toBe(4);
    const gaps = attempts.slice(1).map((t, i) => t - attempts[i]);
    expect(gaps[0]).toBeGreaterThanOrEqual(1000);
    expect(gaps[1]).toBeGreaterThanOrEqual(2000);
    expect(gaps[2]).toBeGreaterThanOrEqual(4000);
    expect(mocks.toast).toHaveBeenCalledTimes(1);
  });
});
