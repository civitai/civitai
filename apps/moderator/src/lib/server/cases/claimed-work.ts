// Bounded so the checks below stay linear on a long pasted answer.
const URL_IN_TEXT = /https?:\/\/[^\s<>"'()]{1,2048}/gi;
// Anchored on the @ so it stays linear; run per path segment.
const EMAIL_LIKE = /[^@]@[^@]+\.[a-z]{2,}/i;

/**
 * The web links in a claimant's "work" answer, for a reviewer without `cases.pii` (Legal, 2026-12-11):
 * http(s) links only, cut to origin and path, since a query, fragment or login part can carry contact
 * details. A link whose path still reads as an email address is dropped. Shown on screen only.
 */
export function claimedWorkUrls(work: unknown): string[] | null {
  if (typeof work !== 'string') return null;
  const out = new Set<string>();
  for (const match of work.matchAll(URL_IN_TEXT)) {
    let url: URL;
    try {
      url = new URL(trimTrailingPunctuation(match[0]));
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
    if (readable.split(/[\s/]/).some((part) => EMAIL_LIKE.test(part))) continue;
    out.add(shown);
  }
  return [...out];
}

function trimTrailingPunctuation(text: string) {
  let end = text.length;
  while (end > 0 && '.,;:!?'.includes(text[end - 1])) end--;
  return text.slice(0, end);
}
