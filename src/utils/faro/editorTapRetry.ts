import { faro } from '@grafana/faro-web-sdk';

/**
 * Tap-retry signal for the /generate prompt editor's touch height hold (`generateEditorTouchHold`):
 * counts a second tap on the same spot right after the tap that left the editor, which is what a
 * tap the hold's release moved out from under the finger looks like. Runs in both arms; the off arm
 * is the baseline.
 *
 * Read from the Faro RUM event lines, split by the experiment arm:
 *
 *   sum by (session_attr_exp_generate_editor_touch_hold) (
 *     count_over_time({source="faro-rum"} |= `kind=event` |= `generate_editor_tap_retry` [$__auto])
 *   )
 */

export const EDITOR_TAP_RETRY_EVENT = 'generate_editor_tap_retry';
/** The first tap must come this soon after the blur: it is the tap that moved focus away. */
export const FIRST_TAP_MS = 300;
/** The second tap must come this soon after the first. */
export const RETRY_WINDOW_MS = 1000;
/** And land this close to it. */
export const RETRY_RADIUS_PX = 32;

export type Tap = { x: number; y: number; t: number };

/**
 * The detector's state machine, pure so it can be tested without a browser. `blurAt` is when the
 * editor lost focus; feed it every tap after that. Returns true exactly once, on the retry tap.
 * `done` is true once nothing further can match, so the caller can stop listening.
 */
export function createTapRetryDetector(blurAt: number) {
  let first: Tap | null = null;
  let done = false;
  return {
    get done() {
      return done;
    },
    tap(tap: Tap): boolean {
      if (done) return false;
      if (!first) {
        if (tap.t - blurAt > FIRST_TAP_MS) {
          done = true;
          return false;
        }
        first = tap;
        return false;
      }
      done = true;
      return (
        tap.t - first.t <= RETRY_WINDOW_MS &&
        Math.abs(tap.x - first.x) <= RETRY_RADIUS_PX &&
        Math.abs(tap.y - first.y) <= RETRY_RADIUS_PX
      );
    },
  };
}

export interface WatchTapRetryDeps {
  /** Injectable for tests; defaults to the global Faro instance (absent: no-op). */
  pushEvent?: (name: string, attributes: Record<string, string>) => void;
}

/**
 * Watch the taps after an editor blur for a retry, and emit the event if one comes. Listens on the
 * window (capture, passive) for at most `FIRST_TAP_MS + RETRY_WINDOW_MS`; returns a stop function.
 */
export function watchTapRetry(held: boolean, deps: WatchTapRetryDeps = {}): () => void {
  const detector = createTapRetryDetector(performance.now());
  const onClick = (event: MouseEvent) => {
    const retried = detector.tap({ x: event.clientX, y: event.clientY, t: performance.now() });
    if (retried) {
      try {
        const pushEvent = deps.pushEvent ?? faro?.api?.pushEvent?.bind(faro.api);
        pushEvent?.(EDITOR_TAP_RETRY_EVENT, { held: String(held), sampleRate: '1' });
      } catch {
        // The editor must survive its own telemetry.
      }
    }
    if (detector.done) stop();
  };
  const timer = window.setTimeout(() => stop(), FIRST_TAP_MS + RETRY_WINDOW_MS);
  window.addEventListener('click', onClick, { capture: true, passive: true });
  function stop() {
    window.clearTimeout(timer);
    window.removeEventListener('click', onClick, { capture: true });
  }
  return stop;
}
