// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import {
  useMarkLineLive,
  useTreeFarmLineIsLive,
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
