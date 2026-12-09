/** Whether two URLs name the same blob. Sample URLs are presigned, and the orchestrator re-mints the
 *  signature query on every read of the run — so only origin + path identify the file. */
export function sameBlob(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    const x = new URL(a);
    const y = new URL(b);
    return x.origin === y.origin && x.pathname === y.pathname;
  } catch {
    return false;
  }
}

/** Re-read this long before a signature expires, so nothing on the page is ever handed an expired URL. */
const RESIGN_LEAD_MS = 60_000;

/** How long until the page should re-read the run for fresh signatures: a minute before the earliest
 *  `exp` among `urls`. Null when none carries a readable expiry, or the earliest is already inside
 *  that minute — a read that hands back the same stale URL must not schedule another. */
export function resignDelayMs(
  urls: (string | null | undefined)[],
  now = Date.now()
): number | null {
  let earliest = Infinity;
  for (const url of urls) {
    if (!url) continue;
    let exp: string | null;
    try {
      exp = new URL(url).searchParams.get('exp');
    } catch {
      continue;
    }
    const at = exp ? Date.parse(exp) : NaN;
    if (at < earliest) earliest = at;
  }
  if (earliest === Infinity) return null;
  const delay = earliest - RESIGN_LEAD_MS - now;
  return delay > 0 ? delay : null;
}
