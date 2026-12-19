// @vitest-environment jsdom
// jsdom for `watchTapRetry`: it listens for clicks on the window.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createTapRetryDetector,
  EDITOR_TAP_RETRY_EVENT,
  FIRST_TAP_MS,
  RETRY_WINDOW_MS,
  watchTapRetry,
} from '~/utils/faro/editorTapRetry';

// The blur is at t=1000 in every case, so a tap's `t` never equals a window constant by accident.
const BLUR = 1000;

describe('createTapRetryDetector', () => {
  it('counts a second tap on the same spot soon after the tap that left the editor', () => {
    const d = createTapRetryDetector(BLUR);
    expect(d.tap({ x: 100, y: 400, t: 1040 })).toBe(false);
    expect(d.tap({ x: 110, y: 390, t: 1700 })).toBe(true);
    expect(d.done).toBe(true);
    // Once only.
    expect(d.tap({ x: 110, y: 390, t: 1750 })).toBe(false);
  });

  it('ignores a first tap that came long after the blur (it did not leave the editor)', () => {
    const d = createTapRetryDetector(BLUR);
    expect(d.tap({ x: 100, y: 400, t: 1450 })).toBe(false);
    expect(d.done).toBe(true);
    expect(d.tap({ x: 100, y: 400, t: 1500 })).toBe(false);
  });

  it('ignores a second tap that came too late', () => {
    const d = createTapRetryDetector(BLUR);
    d.tap({ x: 100, y: 400, t: 1040 });
    expect(d.tap({ x: 100, y: 400, t: 2200 })).toBe(false);
  });

  it('ignores a second tap somewhere else', () => {
    const across = createTapRetryDetector(BLUR);
    across.tap({ x: 100, y: 400, t: 1040 });
    expect(across.tap({ x: 180, y: 400, t: 1300 })).toBe(false);
    const down = createTapRetryDetector(BLUR);
    down.tap({ x: 100, y: 400, t: 1040 });
    expect(down.tap({ x: 100, y: 470, t: 1300 })).toBe(false);
  });

  it('names the event the RUM query reads', () => {
    expect(EDITOR_TAP_RETRY_EVENT).toBe('generate_editor_tap_retry');
  });
});

describe('watchTapRetry', () => {
  // Fake timers only: `performance.now()` stays real, so every tap below is within the detector's
  // windows, and only the stop timer can end the watch.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const tap = (x: number, y: number) =>
    window.dispatchEvent(new MouseEvent('click', { clientX: x, clientY: y, bubbles: true }));

  it.each([
    [true, 'true'],
    [false, 'false'],
  ])('sends one event for a retry, held %s', (held, expected) => {
    const pushEvent = vi.fn();
    watchTapRetry(held, { pushEvent });
    tap(100, 400);
    tap(110, 390);
    tap(110, 390);
    expect(pushEvent.mock.calls).toEqual([
      ['generate_editor_tap_retry', { held: expected, sampleRate: '1' }],
    ]);
  });

  it('sends nothing for a second tap elsewhere', () => {
    const pushEvent = vi.fn();
    watchTapRetry(true, { pushEvent });
    tap(100, 400);
    tap(300, 700);
    expect(pushEvent).not.toHaveBeenCalled();
  });

  it('stops listening once the window closes', () => {
    const pushEvent = vi.fn();
    watchTapRetry(true, { pushEvent });
    vi.advanceTimersByTime(FIRST_TAP_MS + RETRY_WINDOW_MS + 1);
    tap(100, 400);
    tap(100, 400);
    expect(pushEvent).not.toHaveBeenCalled();
  });

  it('stops listening when stopped', () => {
    const pushEvent = vi.fn();
    const stop = watchTapRetry(false, { pushEvent });
    stop();
    tap(100, 400);
    tap(100, 400);
    expect(pushEvent).not.toHaveBeenCalled();
  });
});
