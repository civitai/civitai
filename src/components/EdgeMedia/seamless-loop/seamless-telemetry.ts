import { faro } from '@grafana/faro-web-sdk';
import type { FallbackReason } from '~/components/EdgeMedia/seamless-loop/seamless-loop-engine';

/** Faro events (→ Loki `event_name=`), read per browser family at Flipt-on, +1 h and +24 h. */
export const SEAMLESS_LOOP_START_EVENT = 'seamless-loop-start';
export const SEAMLESS_LOOP_FALLBACK_EVENT = 'seamless-loop-fallback';
/** Starts are sampled; the rate rides on each event, so fallbacks ÷ (starts ÷ rate) is the rate. */
export const SEAMLESS_LOOP_START_SAMPLE_RATE = 0.1;

type Deps = {
  pushEvent?: (name: string, attributes: Record<string, string>) => void;
  random?: () => number;
  userAgent?: string;
};

export function browserFamily(userAgent: string) {
  if (/Firefox\//.test(userAgent)) return 'firefox';
  if (/Edg\//.test(userAgent)) return 'edge';
  if (/Chrome\//.test(userAgent)) return 'chrome';
  if (/Version\/[\d.]+.*Safari/.test(userAgent)) return 'safari';
  return 'other';
}

function push(name: string, attributes: Record<string, string>, deps: Deps) {
  try {
    const pushEvent = deps.pushEvent ?? faro?.api?.pushEvent?.bind(faro.api);
    pushEvent?.(name, {
      browser: browserFamily(deps.userAgent ?? navigator.userAgent),
      ...attributes,
    });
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
 * Every fallback to `<video loop>`. `proxy-loaded` isn't one: the CDN let the Firefox proxy's
 * credentialed request through, so the menu items came back. The read-back counts it apart.
 */
export function reportSeamlessFallback(reason: FallbackReason, deps: Deps = {}) {
  push(SEAMLESS_LOOP_FALLBACK_EVENT, { reason }, deps);
}
