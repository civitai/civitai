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
const MINUTE = 60_000;

let local: ReturnType<typeof makeStore>;
let session: ReturnType<typeof makeStore>;
let clock = 1_000_000;
const log = vi.fn();
const boot = (hints?: { cores?: number; memoryGb?: number }) =>
  new PreviewBudget({ local, session, hints, now: () => clock, log });

/** Moves the budget's clock and its timers together. */
const pass = (ms: number) => {
  clock += ms;
  vi.advanceTimersByTime(ms);
};
/** Reports trouble `n` times, each past the cooldown. */
const troubleTimes = (b: PreviewBudget, n: number) => {
  for (let i = 0; i < n; i++) {
    clock += 11_000;
    b.reportTrouble();
  }
};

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

    test('is ignored while the page is hidden', () => {
      const b = boot();
      b.pageHidden();
      troubleTimes(b, 5);
      expect(b.ceiling).toBe(DEFAULT_PREVIEW_CEILING);
      b.pageShown();
      troubleTimes(b, 1);
      expect(b.ceiling).toBe(DEFAULT_PREVIEW_CEILING - 4);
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
    test('a ceiling lowered by trouble is back to the default after a day', () => {
      boot().reportTrouble();
      clock += DAY - 1;
      expect(boot().ceiling).toBe(DEFAULT_PREVIEW_CEILING - 4);
      clock += 2;
      expect(boot().ceiling).toBe(DEFAULT_PREVIEW_CEILING);
    });

    test('trouble at the floor climbs back to the default within the session', () => {
      const b = boot();
      troubleTimes(b, 10);
      expect(b.ceiling).toBe(MIN_PREVIEW_CEILING);
      const s = startPreviews(b, DEFAULT_PREVIEW_CEILING);
      expect(s.playing).toBe(MIN_PREVIEW_CEILING);

      pass(MINUTE);
      expect(b.ceiling).toBe(MIN_PREVIEW_CEILING + 4);
      pass(4 * MINUTE);
      expect(b.ceiling).toBe(DEFAULT_PREVIEW_CEILING);
      expect(s.playing).toBe(DEFAULT_PREVIEW_CEILING);
    });

    test('a floor saved before the recovery cap existed climbs back within the session', () => {
      local.setItem('edgevideo-preview-ceiling', JSON.stringify({ ceiling: 4, updatedAt: clock }));
      const b = boot();
      expect(b.ceiling).toBe(MIN_PREVIEW_CEILING);
      pass(5 * MINUTE);
      expect(b.ceiling).toBe(DEFAULT_PREVIEW_CEILING);
    });

    test('trouble during the stable minute starts it over', () => {
      const b = boot();
      troubleTimes(b, 1);
      pass(5_000);
      b.reportTrouble(); // inside the cooldown: no step, but still not stable
      pass(MINUTE - 1_000);
      expect(b.ceiling).toBe(DEFAULT_PREVIEW_CEILING - 4);
      pass(1_000);
      expect(b.ceiling).toBe(DEFAULT_PREVIEW_CEILING);
    });

    test('time in a hidden tab does not count as stable', () => {
      const b = boot();
      troubleTimes(b, 1);
      b.pageHidden();
      pass(10 * MINUTE);
      expect(b.ceiling).toBe(DEFAULT_PREVIEW_CEILING - 4);
      b.pageShown();
      pass(MINUTE);
      expect(b.ceiling).toBe(DEFAULT_PREVIEW_CEILING);
    });

    test('a crash caps recovery at the halved ceiling, lifting one step a day', () => {
      startPreviews(boot(), PROBE_ARM_ABOVE + 1);
      const b = boot();
      expect(b.ceiling).toBe(12);
      troubleTimes(b, 1);
      pass(10 * MINUTE);
      expect(b.ceiling).toBe(12);

      clock += DAY;
      const nextDay = boot();
      expect(nextDay.ceiling).toBe(16);
      pass(10 * MINUTE);
      expect(nextDay.ceiling).toBe(16);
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
