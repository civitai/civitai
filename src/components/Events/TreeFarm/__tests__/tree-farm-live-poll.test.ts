// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  goalPollMs,
  linePollMs,
  milestonePollMs,
  useMarkLineLive,
  useMarkLiveSurface,
  useRefetchOnScreen,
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
    expect(polls(false).line).toBeGreaterThan(down.line as number);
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
