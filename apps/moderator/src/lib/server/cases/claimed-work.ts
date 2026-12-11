const URL_IN_TEXT = /https?:\/\/[^\s<>"'()]+/gi;
const EMAIL_LIKE = /[^\s/@]+@[^\s/@]+\.[a-z]{2,}/i;

/**
 * The web links in a claimant's "work" answer, for a reviewer without `cases.pii` (Legal, 2026-12-11):
 * http(s) links only, cut to origin and path, since a query, fragment or login part can carry contact
 * details. A link whose path still reads as an email address is dropped. Shown on screen only.
 */
export function claimedWorkUrls(work: unknown): string[] {
  if (typeof work !== 'string') return [];
  const out = new Set<string>();
  for (const match of work.matchAll(URL_IN_TEXT)) {
    let url: URL;
    try {
      url = new URL(match[0].replace(/[.,;:!?]+$/, ''));
    } catch {
      continue;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
    const shown = `${url.origin}${url.pathname === '/' ? '' : url.pathname}`;
    let readable = shown;
    try {
      readable = decodeURIComponent(shown);
    } catch {
      // A malformed escape is checked as written.
    }
    if (EMAIL_LIKE.test(readable)) continue;
    out.add(shown);
  }
  return [...out];
}
