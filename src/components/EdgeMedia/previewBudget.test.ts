import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  DEFAULT_PREVIEW_CEILING,
  MIN_PREVIEW_CEILING,
  PreviewBudget,
  PROBE_ARM_ABOVE,
} from '~/components/EdgeMedia/previewBudget';

const makeStore = () => {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
};

const DAY = 24 * 60 * 60 * 1000;

let local: ReturnType<typeof makeStore>;
let session: ReturnType<typeof makeStore>;
let clock = 1_000_000;
const log = vi.fn();
const boot = (hints?: { cores?: number; memoryGb?: number }) =>
  new PreviewBudget({ local, session, hints, now: () => clock, log });

/** Starts `n` previews; returns how many are currently granted a slot. */
const startPreviews = (b: PreviewBudget, n: number) => {
  const state = { playing: 0 };
  for (let i = 0; i < n; i++) {
    b.request(
      1,
      () => state.playing++,
      () => state.playing--
    );
  }
  return state;
};

beforeEach(() => {
  vi.useFakeTimers();
  local = makeStore();
  session = makeStore();
  clock = 1_000_000;
  log.mockClear();
});
afterEach(() => vi.useRealTimers());

describe('PreviewBudget', () => {
  test('a healthy device with no stored state is never capped below the default ceiling', () => {
    const b = boot({ cores: 16, memoryGb: 16 });
    const s = startPreviews(b, DEFAULT_PREVIEW_CEILING);
    expect(s.playing).toBe(DEFAULT_PREVIEW_CEILING);
    expect(log).not.toHaveBeenCalled();
  });

  test('a low-end hint lowers the starting ceiling, an absent hint does not', () => {
    expect(boot({ cores: 4 }).ceiling).toBeLessThan(DEFAULT_PREVIEW_CEILING);
    expect(boot({ memoryGb: 2 }).ceiling).toBeLessThan(DEFAULT_PREVIEW_CEILING);
    expect(boot({}).ceiling).toBe(DEFAULT_PREVIEW_CEILING);
    expect(boot().ceiling).toBe(DEFAULT_PREVIEW_CEILING);
  });

  test('previews past the ceiling wait, and the next starts when one is released', () => {
    const b = boot();
    b.resetForTest(2);
    const grants: string[] = [];
    const releases = ['a', 'b', 'c'].map((name) =>
      b.request(
        1,
        () => grants.push(name),
        () => undefined
      )
    );
    expect(grants).toEqual(['a', 'b']);
    releases[0]();
    expect(grants).toEqual(['a', 'b', 'c']);
  });

  test('the most visible waiting preview starts first', () => {
    const b = boot();
    b.resetForTest(1);
    const grants: string[] = [];
    const first = b.request(
      1,
      () => grants.push('first'),
      () => undefined
    );
    b.request(
      0.3,
      () => grants.push('low'),
      () => undefined
    );
    b.request(
      0.9,
      () => grants.push('high'),
      () => undefined
    );
    first();
    expect(grants).toEqual(['first', 'high']);
  });

  describe('crash probe', () => {
    test('more than the arm level playing leaves a probe; a clean page exit clears it', () => {
      const b = boot();
      startPreviews(b, PROBE_ARM_ABOVE);
      expect(session.data.size).toBe(0);
      startPreviews(b, 1);
      expect(session.data.size).toBe(1);
      b.pageHidden();
      expect(session.data.size).toBe(0);
    });

    test('a probe still there at the next load halves the ceiling and is consumed', () => {
      const first = boot();
      startPreviews(first, PROBE_ARM_ABOVE + 1);
      // The tab dies: no pagehide, no timer.
      const next = boot();
      expect(next.ceiling).toBe(DEFAULT_PREVIEW_CEILING / 2);
      expect(session.data.size).toBe(0);
      expect(boot().ceiling).toBe(12);
    });

    test('repeated crashes keep halving until the ceiling is too low to arm the probe', () => {
      const seen: number[] = [];
      for (let i = 0; i < 6; i++) {
        const b = boot();
        seen.push(b.ceiling);
        startPreviews(b, PROBE_ARM_ABOVE + 1);
      }
      expect(seen).toEqual([24, 12, 6, 6, 6, 6]);
    });

    test('after the stable window the probe only re-arms for a higher count', () => {
      const b = boot();
      const releases = Array.from({ length: PROBE_ARM_ABOVE + 4 }, () =>
        b.request(
          1,
          () => undefined,
          () => undefined
        )
      );
      vi.advanceTimersByTime(10_000);
      expect(session.data.size).toBe(0);

      // Same count again (one leaves, one arrives): not a new high.
      releases[0]();
      b.request(
        1,
        () => undefined,
        () => undefined
      );
      expect(session.data.size).toBe(0);

      // One more than ever held before arms it.
      b.request(
        1,
        () => undefined,
        () => undefined
      );
      expect(session.data.size).toBe(1);
    });

    test('a page shown again with many previews playing re-arms the probe', () => {
      const b = boot();
      startPreviews(b, PROBE_ARM_ABOVE + 1);
      b.pageHidden();
      expect(session.data.size).toBe(0);
      b.pageShown();
      expect(session.data.size).toBe(1);
    });

    test('a count that holds for the stable window is not a crash', () => {
      const b = boot();
      startPreviews(b, PROBE_ARM_ABOVE + 4);
      vi.advanceTimersByTime(10_000);
      expect(session.data.size).toBe(0);
      expect(boot().ceiling).toBe(DEFAULT_PREVIEW_CEILING);
    });
  });

  describe('trouble', () => {
    test('steps the ceiling down, pauses the newest previews and persists it', () => {
      const b = boot();
      b.resetForTest(8);
      const revoked: number[] = [];
      for (let i = 0; i < 8; i++)
        b.request(
          1,
          () => undefined,
          () => revoked.push(i)
        );
      b.reportTrouble();
      expect(b.ceiling).toBe(4);
      expect(revoked).toEqual([7, 6, 5, 4]);
      expect(boot().ceiling).toBe(4);
    });

    test('a burst of reports is one step', () => {
      const b = boot();
      b.reportTrouble();
      b.reportTrouble();
      b.reportTrouble();
      expect(b.ceiling).toBe(DEFAULT_PREVIEW_CEILING - 4);
      clock += 11_000;
      b.reportTrouble();
      expect(b.ceiling).toBe(DEFAULT_PREVIEW_CEILING - 8);
    });

    test('never goes under the floor', () => {
      const b = boot();
      for (let i = 0; i < 20; i++) {
        clock += 11_000;
        b.reportTrouble();
      }
      expect(b.ceiling).toBe(MIN_PREVIEW_CEILING);
    });
  });

  describe('recovery', () => {
    test('a lowered ceiling rises a step once a day has passed without trouble', () => {
      boot().reportTrouble();
      clock += DAY - 1;
      expect(boot().ceiling).toBe(DEFAULT_PREVIEW_CEILING - 4);
      clock += 2;
      expect(boot().ceiling).toBe(DEFAULT_PREVIEW_CEILING);
    });

    test('recovery never passes the hint ceiling', () => {
      // A stored 6 plus one step would be 10, over the low-end hint of 8.
      local.setItem('edgevideo-preview-ceiling', JSON.stringify({ ceiling: 6, updatedAt: clock }));
      clock += DAY;
      expect(boot({ cores: 2 }).ceiling).toBe(8);
    });
  });

  test('storage that throws leaves the defaults in place', () => {
    const broken = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
      removeItem: () => {
        throw new Error('blocked');
      },
    };
    const b = new PreviewBudget({ local: broken, session: broken, now: () => clock, log });
    expect(b.ceiling).toBe(DEFAULT_PREVIEW_CEILING);
    expect(() => startPreviews(b, PROBE_ARM_ABOVE + 2)).not.toThrow();
    expect(() => b.reportTrouble()).not.toThrow();
    expect(b.ceiling).toBe(DEFAULT_PREVIEW_CEILING - 4);
  });
});
