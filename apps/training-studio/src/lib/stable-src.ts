/** A presigned URL's blob identity: origin + path. The orchestrator re-mints the signature query on
 *  every read of the run, so the query never identifies the file. Unparseable input is its own key. */
export function signedPath(url: string): string {
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch {
    return url;
  }
}

/** Whether two URLs name the same blob (see signedPath). */
export function sameBlob(a: string, b: string): boolean {
  return a === b || signedPath(a) === signedPath(b);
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
