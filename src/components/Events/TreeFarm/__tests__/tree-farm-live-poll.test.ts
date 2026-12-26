// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SHIPPED_POLL_REREAD_AGAIN_MS,
  goalPollMs,
  linePollMs,
  milestonePollMs,
  profileTreePollMs,
  useMarkLineLive,
  useMarkLiveSurface,
  useRefetchOnScreen,
  useRereadShippedOnCountRise,
  useTreeFarmLineIsLive,
  useTreeFarmOnScreen,
} from '~/components/Events/TreeFarm/tree-farm-live';

/**
 * The line stops polling only while its pushes reach the page: a useTreeFarmLive subscribed to a
 * topic over a live connection. Anywhere else (signals down, no topic, a surface that never mounts
 * it, such as the homepage header) the poll is all that keeps the count moving.
 */

const TOPIC = 'tree-farm:treefarm2026:line';
let seen: boolean[] = [];
function Probe() {
  seen.push(useTreeFarmLineIsLive());
  return null;
}
function Live({ topic, connected }: { topic: string | null; connected: boolean }) {
  useMarkLineLive(topic, connected);
  return null;
}

let root: ReturnType<typeof createRoot> | null = null;
type Sub = { topic: string | null; connected: boolean };
const render = (...subs: Sub[]) =>
  act(() => {
    root ??= createRoot(document.createElement('div'));
    root.render([
      createElement(Probe, { key: 'p' }),
      ...subs.map((sub, i) => createElement(Live, { key: i, ...sub })),
    ]);
  });
const isLive = () => seen[seen.length - 1];

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  seen = [];
});

describe('whether the line polls', () => {
  it('stops polling while subscribed over a live connection', () => {
    render({ topic: TOPIC, connected: true });
    expect(isLive()).toBe(true);
  });

  it('polls with the signals connection down, and stops once it is back', () => {
    render({ topic: TOPIC, connected: false });
    expect(isLive()).toBe(false);
    render({ topic: TOPIC, connected: true });
    expect(isLive()).toBe(true);
  });

  it('polls with no topic to subscribe to', () => {
    render({ topic: null, connected: true });
    expect(isLive()).toBe(false);
  });

  it('polls again once the subscriber leaves', () => {
    render({ topic: TOPIC, connected: true });
    expect(isLive()).toBe(true);
    render();
    expect(isLive()).toBe(false);
  });

  // The page's line section and the homepage banner can both be subscribed.
  it('keeps polling stopped while another subscriber is still mounted', () => {
    render({ topic: TOPIC, connected: true }, { topic: TOPIC, connected: true });
    render({ topic: TOPIC, connected: true });
    expect(isLive()).toBe(true);
  });
});

/**
 * Off screen, the page drops the topic and pauses the line and goal polls. A surface on screen must
 * never be left with neither: with signals down it is not live, so it polls.
 */
describe('pausing while every live surface is off screen', () => {
  let state: { onScreen: boolean; live: boolean }[] = [];
  const refetch = vi.fn();
  function Page() {
    state.push({ onScreen: useTreeFarmOnScreen(), live: useTreeFarmLineIsLive() });
    useRefetchOnScreen(refetch);
    return null;
  }
  function Surface({ inView }: { inView: boolean }) {
    useMarkLiveSurface(inView);
    return null;
  }
  const show = (surfaces: boolean[], sub?: Sub) =>
    act(() => {
      root ??= createRoot(document.createElement('div'));
      root.render([
        createElement(Page, { key: 'p' }),
        ...surfaces.map((inView, i) => createElement(Surface, { key: i, inView })),
        ...(sub ? [createElement(Live, { key: 'l', ...sub })] : []),
      ]);
    });
  const now = () => state[state.length - 1];
  const polls = (signedIn: boolean) => {
    const { onScreen, live } = now();
    return {
      line: linePollMs({ onScreen, live, signedIn }),
      goal: goalPollMs({ onScreen, live, signedIn }),
      milestones: milestonePollMs({ onScreen }),
    };
  };
  const polling = (p: ReturnType<typeof polls>) =>
    Object.values(p).every((ms) => typeof ms === 'number' && ms > 0);

  afterEach(() => {
    state = [];
    refetch.mockClear();
  });

  // The homepage header registers no surface yet: it must keep polling.
  it('never pauses a page that registers no surface', () => {
    show([]);
    expect(now().onScreen).toBe(true);
    expect(polling(polls(true))).toBe(true);
  });

  it('pauses both polls only while every surface is off screen', () => {
    show([false, false]);
    expect(polls(true)).toEqual({ line: false, goal: false, milestones: false });
    show([false, true]);
    expect(polling(polls(true))).toBe(true);
  });

  it('polls a surface on screen while signals are down, and only backstops once live', () => {
    show([true], { topic: TOPIC, connected: false });
    const down = polls(true);
    expect(polling(down)).toBe(true);
    expect(polls(false).line).toBe(down.line);
    show([true], { topic: TOPIC, connected: true });
    // Live: the goal keeps a slow backstop, since a dropped rung push would leave a reward unclaimable.
    const live = polls(true);
    expect(polling(live)).toBe(true);
    expect(live.line).toBeGreaterThan(down.line as number);
    expect(live.goal).toBeGreaterThan(down.goal as number);
  });

  it('re-reads once when a surface comes back on screen, not on mount', () => {
    show([true]);
    expect(refetch).not.toHaveBeenCalled();
    show([false]);
    show([true]);
    expect(refetch).toHaveBeenCalledTimes(1);
  });
});

// Signals connect for signed-in viewers only: without this a signed-out shipped list never gains a tree.
describe('re-reading the shipped list when the polled count rises', () => {
  const reread = vi.fn();
  function List({ count }: { count: number | null }) {
    useRereadShippedOnCountRise(count, reread);
    return null;
  }
  const show = (count: number | null, sub?: Sub) =>
    act(() => {
      root ??= createRoot(document.createElement('div'));
      root.render([
        createElement(List, { key: 'list', count }),
        ...(sub ? [createElement(Live, { key: 'l', ...sub })] : []),
      ]);
    });

  afterEach(() => {
    reread.mockClear();
    vi.useRealTimers();
  });

  it('re-reads when a poll raises the count and no push reaches the page', () => {
    show(790);
    show(790);
    expect(reread).not.toHaveBeenCalled();
    show(791);
    expect(reread).toHaveBeenCalledTimes(1);
  });

  // The first read can come back from the signed-out cache, from before the ship.
  it('re-reads again once the cached list has expired', () => {
    vi.useFakeTimers();
    show(790);
    show(791);
    vi.advanceTimersByTime(SHIPPED_POLL_REREAD_AGAIN_MS - 1);
    expect(reread).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(reread).toHaveBeenCalledTimes(2);
  });

  it('keeps one pending re-read across close rises, and none after unmount', () => {
    vi.useFakeTimers();
    show(790);
    show(791);
    vi.advanceTimersByTime(50_000);
    show(792);
    vi.advanceTimersByTime(SHIPPED_POLL_REREAD_AGAIN_MS);
    expect(reread).toHaveBeenCalledTimes(3);
    show(793);
    act(() => root?.unmount());
    root = null;
    vi.advanceTimersByTime(SHIPPED_POLL_REREAD_AGAIN_MS);
    expect(reread).toHaveBeenCalledTimes(4);
  });

  it('does not re-read when the line loads', () => {
    show(null);
    show(792);
    expect(reread).not.toHaveBeenCalled();
  });

  it('re-reads the first ship', () => {
    show(null);
    show(0);
    show(1);
    expect(reread).toHaveBeenCalledTimes(1);
  });

  it('leaves the re-read to the push once the line is live', () => {
    vi.useFakeTimers();
    show(790, { topic: TOPIC, connected: true });
    show(791, { topic: TOPIC, connected: true });
    vi.advanceTimersByTime(SHIPPED_POLL_REREAD_AGAIN_MS);
    expect(reread).not.toHaveBeenCalled();
  });
});

// Off a live connection the line polls every 30 s, signed in or out; it was 15 s signed in, which
// doubled the line's reads for a list that moves a few trees a minute. Live, only a backstop.
describe('linePollMs', () => {
  it('polls every 30 s when not live, signed in or out', () => {
    expect(linePollMs({ onScreen: true, live: false, signedIn: true })).toBe(30_000);
    expect(linePollMs({ onScreen: true, live: false, signedIn: false })).toBe(30_000);
  });

  it('backstops every 60 s when live', () => {
    expect(linePollMs({ onScreen: true, live: true, signedIn: true })).toBe(60_000);
    expect(linePollMs({ onScreen: true, live: true, signedIn: false })).toBe(60_000);
  });

  it('stops off screen', () => {
    expect(linePollMs({ onScreen: false, live: false, signedIn: true })).toBe(false);
    expect(linePollMs({ onScreen: false, live: true, signedIn: false })).toBe(false);
  });
});

// A signed-out viewer has no signals token, so no push ever reaches a profile card: the card sat at
// 18 / 20 through its tree filling and shipping. Off a live connection it must poll; do not narrow
// this back to full trees only.
describe('profileTreePollMs', () => {
  const on = { onScreen: true, signedIn: false };

  it('polls a filling tree when pushes do not reach the page (signed out)', () => {
    expect(profileTreePollMs('line', { ...on, live: false })).toBe(30_000);
    expect(profileTreePollMs('line', { ...on, live: false, signedIn: true })).toBe(15_000);
  });

  it('leaves a filling tree to its pushes when live', () => {
    expect(profileTreePollMs('line', { ...on, live: true, signedIn: true })).toBe(false);
  });

  it('polls a full tree until it ships, live or not', () => {
    expect(profileTreePollMs('full', { ...on, live: true, signedIn: true })).toBe(15_000);
    expect(profileTreePollMs('full', { onScreen: false, live: false, signedIn: false })).toBe(
      30_000
    );
  });

  it('stops off screen, and once there is no tree', () => {
    expect(profileTreePollMs('line', { onScreen: false, live: false, signedIn: false })).toBe(
      false
    );
    expect(profileTreePollMs(undefined, { ...on, live: false })).toBe(false);
  });
});
