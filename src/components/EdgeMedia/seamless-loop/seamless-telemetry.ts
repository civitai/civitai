import { faro } from '@grafana/faro-web-sdk';
import type { FallbackReason } from '~/components/EdgeMedia/seamless-loop/seamless-loop-engine';

/** Faro events (→ Loki `event_name=`); the browser comes from Faro's own meta. */
const SEAMLESS_LOOP_START_EVENT = 'seamless-loop-start';
const SEAMLESS_LOOP_FALLBACK_EVENT = 'seamless-loop-fallback';
/** Starts are sampled; the rate rides on each event, so fallbacks ÷ (starts ÷ rate) is the rate. */
const SEAMLESS_LOOP_START_SAMPLE_RATE = 0.1;

type Deps = {
  pushEvent?: (name: string, attributes: Record<string, string>) => void;
  random?: () => number;
};

function push(name: string, attributes: Record<string, string>, deps: Deps) {
  try {
    const pushEvent = deps.pushEvent ?? faro?.api?.pushEvent?.bind(faro.api);
    pushEvent?.(name, attributes);
  } catch {
    // Telemetry must never break playback.
  }
}

/** A player that reached playing, with its start-up times from opening the file. */
export function reportSeamlessStart(
  timings: { firstFrameMs?: number; playingMs?: number },
  deps: Deps = {}
) {
  if ((deps.random ?? Math.random)() >= SEAMLESS_LOOP_START_SAMPLE_RATE) return;
  push(
    SEAMLESS_LOOP_START_EVENT,
    {
      sampleRate: String(SEAMLESS_LOOP_START_SAMPLE_RATE),
      firstFrameMs: String(timings.firstFrameMs ?? ''),
      playingMs: String(timings.playingMs ?? ''),
    },
    deps
  );
}

/**
 * Every fallback to `<video loop>`, and `proxy-loaded`, which isn't one: the CDN let the Firefox
 * proxy's credentialed request through, so the menu items came back. Count it apart.
 */
export function reportSeamlessFallback(reason: FallbackReason, deps: Deps = {}) {
  push(SEAMLESS_LOOP_FALLBACK_EVENT, { reason }, deps);
}
