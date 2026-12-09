/**
 * Replay freshness for the App Blocks internal callbacks. The signer stamps an integer
 * unix-epoch-seconds `ts` inside the authenticated body, so a replayed callback carries its
 * original, now-stale value and falls outside the window.
 */
export const CALLBACK_TS_TOLERANCE_SECONDS = 300;

export type CallbackTimestampCheck = { ok: true } | { ok: false; reason: string };

/**
 * `allowMissing` accepts a body with no `ts` (absent or null); a `ts` that is present is always
 * held to the window. Only a callback whose signer is not known to stamp `ts` may pass it.
 */
export function checkCallbackTimestamp(
  ts: unknown,
  opts: { nowSec?: number; allowMissing?: boolean } = {}
): CallbackTimestampCheck {
  if (ts === undefined || ts === null) {
    return opts.allowMissing ? { ok: true } : { ok: false, reason: 'ts missing' };
  }
  if (typeof ts !== 'number' || !Number.isFinite(ts)) {
    return { ok: false, reason: 'ts present but not a finite number' };
  }
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const skew = Math.abs(nowSec - ts);
  if (skew > CALLBACK_TS_TOLERANCE_SECONDS) {
    return { ok: false, reason: `ts skew ${skew}s exceeds ${CALLBACK_TS_TOLERANCE_SECONDS}s` };
  }
  return { ok: true };
}
