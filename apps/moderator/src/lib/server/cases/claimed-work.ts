// Bounded so the checks below stay linear on a long pasted answer.
const URL_IN_TEXT = /https?:\/\/[^\s<>"'()]{1,2048}/gi;
// Anchored on the @ so it stays linear; run per path segment.
const EMAIL_LIKE = /[^@]@[^@]+\.[a-z]{2,}/i;
// A messaging link is the claimant's contact, not their work (Legal, 2026-12-11).
const MESSAGING_HOSTS = [
  'wa.me',
  'whatsapp.com',
  't.me',
  'telegram.me',
  'signal.me',
  'm.me',
  'line.me',
  'viber.com',
  'ig.me',
  'discord.gg',
];
const onHost = (host: string, h: string) => host === h || host.endsWith(`.${h}`);
const isMessagingLink = (url: URL) =>
  MESSAGING_HOSTS.some((h) => onHost(url.hostname, h)) ||
  // Discord profiles and DMs; a server channel link stays.
  (['discord.com', 'discordapp.com'].some((h) => onHost(url.hostname, h)) &&
    /^\/(users\/|channels\/(@|%40)me(\/|$))/i.test(url.pathname));

/**
 * The web links in a claimant's "work" answer, for a viewer without `cases.pii` (Legal, 2026-12-11):
 * http(s) links only, cut to origin and path, since a query, fragment or login part can carry contact
 * details. A link whose path reads as an email address, or will not decode, is dropped.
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
    if (isMessagingLink(url)) continue;
    const shown = `${url.origin}${url.pathname === '/' ? '' : url.pathname}`;
    let readable: string;
    try {
      readable = decodeURIComponent(shown);
    } catch {
      continue; // A malformed escape could hide an encoded address: fail closed.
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
