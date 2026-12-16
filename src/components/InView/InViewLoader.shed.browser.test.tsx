import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { renderWithProviders } from '../../../test/component-setup';
import { advanceBy, advanceUntil } from '../../../test/fakeTimeouts';
import { ScriptedTrpcNetwork, scriptedError } from '../../../test/scriptedTrpcNetwork';
import { Notifications } from '@mantine/notifications';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import { BrowsingSettingsAddonsProvider } from '~/providers/BrowsingSettingsAddonsProvider';
import { HiddenPreferencesProvider } from '~/components/HiddenPreferences/HiddenPreferencesProvider';

/**
 * feed-go sheds /models next-page requests with a 503 under load. The feed must back off between
 * attempts and toast once per failure streak, not retry every 0.5s with a toast each time.
 */

const { InViewLoader } = await import('~/components/InView/InViewLoader');
const { useQueryModels } = await import('~/components/Model/model.utils');

/** Every toast that reaches the screen, counted as it mounts since toasts auto-close. */
let toasts: Set<Element>;
let observer: MutationObserver;
const collectToasts = () =>
  document.querySelectorAll('.mantine-Notification-root').forEach((el) => toasts.add(el));

function Feed() {
  const { fetchNextPage, hasNextPage, isFetching } = useQueryModels({});
  return hasNextPage ? (
    <InViewLoader loadFn={fetchNextPage} loadCondition={!isFetching}>
      <div>loading more</div>
    </InViewLoader>
  ) : null;
}

let attempts: number[];
let outcomes: boolean[];

function answer(path: string, input: unknown) {
  if (path === 'hiddenPreferences.getHidden') return {};
  if (path === 'system.getBrowsingSettingAddons') return [];
  const cursor = (input as { cursor?: unknown } | undefined)?.cursor;
  if (cursor == null) return { items: [], nextCursor: 2 };
  attempts.push(Date.now());
  if (outcomes.shift() ?? false) return scriptedError('SERVICE_UNAVAILABLE', 'Service Unavailable');
  return { items: [], nextCursor: 3 };
}

/**
 * The IntersectionObserver reports on the browser's real frames, which the fake clock does not
 * drive: without waiting for it the loader can still be out of view when the test starts advancing.
 */
async function untilInView() {
  for (let i = 0; i < 200 && !document.body.textContent?.includes('loading more'); i++) {
    await advanceBy(10, 10);
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
  expect(document.body.textContent).toContain('loading more');
}

beforeEach(() => {
  attempts = [];
  toasts = new Set();
  observer = new MutationObserver(collectToasts);
  observer.observe(document.body, { childList: true, subtree: true });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});

afterEach(() => {
  observer.disconnect();
  vi.useRealTimers();
});

describe('a shed (503) next page in the models feed', () => {
  test('retries back off exponentially and the failure streak toasts once', async () => {
    outcomes = Array(100).fill(true);
    await renderWithProviders(
      <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
        <Notifications />
        <BrowserSettingsProvider>
          <BrowsingSettingsAddonsProvider>
            <HiddenPreferencesProvider>
              <Feed />
            </HiddenPreferencesProvider>
          </BrowsingSettingsAddonsProvider>
        </BrowserSettingsProvider>
      </ScriptedTrpcNetwork>
    );
    // Initial 1.5s load gate, then the first attempt; back-off waits 1s, 2s, 4s before attempts 2-4.
    await untilInView();
    await advanceUntil(() => expect(attempts.length).toBe(1), 5000);
    await advanceBy(7500);
    // A 0.5s retry loop would have made ~16 attempts in that window.
    expect(attempts.length).toBe(4);
    const gaps = attempts.slice(1).map((t, i) => t - attempts[i]);
    expect(gaps[0]).toBeGreaterThanOrEqual(1000);
    expect(gaps[1]).toBeGreaterThanOrEqual(2000);
    expect(gaps[2]).toBeGreaterThanOrEqual(4000);
    collectToasts();
    expect(toasts.size).toBe(1);
  });

  test('a success resets the back-off to the normal load spacing', async () => {
    // shed, shed, ok, shed, ok
    outcomes = [true, true, false, true, false];
    await renderWithProviders(
      <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
        <Notifications />
        <BrowserSettingsProvider>
          <BrowsingSettingsAddonsProvider>
            <HiddenPreferencesProvider>
              <Feed />
            </HiddenPreferencesProvider>
          </BrowsingSettingsAddonsProvider>
        </BrowserSettingsProvider>
      </ScriptedTrpcNetwork>
    );
    await untilInView();
    await advanceUntil(() => expect(attempts.length).toBe(5), 10_000);
    const gaps = attempts.slice(1).map((t, i) => t - attempts[i]);
    expect(gaps[0]).toBeGreaterThanOrEqual(1000);
    expect(gaps[1]).toBeGreaterThanOrEqual(2000);
    // attempt 3 succeeded: the next page follows after loadTimeout, and a later shed starts the
    // back-off over at 1s rather than continuing from 4s
    expect(gaps[2]).toBeLessThan(1000);
    expect(gaps[3]).toBeGreaterThanOrEqual(1000);
    expect(gaps[3]).toBeLessThan(2000);
  });

  test('a loadFn that rejects backs off too', async () => {
    const loadTimes: number[] = [];
    const loadFn = () => {
      loadTimes.push(Date.now());
      return loadTimes.length <= 2 ? Promise.reject(new Error('shed')) : Promise.resolve();
    };
    await renderWithProviders(
      <InViewLoader loadFn={loadFn} loadCondition>
        <div>loading more</div>
      </InViewLoader>
    );
    await untilInView();
    await advanceUntil(() => expect(loadTimes.length).toBe(3), 10_000);
    expect(loadTimes[1] - loadTimes[0]).toBeGreaterThanOrEqual(1000);
    expect(loadTimes[1] - loadTimes[0]).toBeLessThan(2000);
    expect(loadTimes[2] - loadTimes[1]).toBeGreaterThanOrEqual(2000);
    expect(loadTimes[2] - loadTimes[1]).toBeLessThan(4000);
  });
});
