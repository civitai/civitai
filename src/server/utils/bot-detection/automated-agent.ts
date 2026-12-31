/**
 * Is this User-Agent a crawler, link unfurler or other automated fetcher?
 *
 * Three uses, none of them access control:
 * - ATTRIBUTION: deciding whether a request should count as a person using something (an
 *   off-site app visit).
 * - The model page's bare-URL redirect (`rendersBareUrlInPlace` in
 *   `~/server/page-data/model-detail`): under `modelBareUrlInPlace` a match keeps the redirect to
 *   the slug URL, where a person gets the same page rendered in place. Both answers are the same
 *   public page with the same canonical, so spoofing the UA either way gains nothing.
 * - The bot HTML cache (`botCacheRefusal` in `~/server/bot-cache/bot-cache`): a cookie-less match
 *   may be answered with the cached anonymous render of a public page instead of a fresh one. That
 *   render is viewer-independent, so spoofing the UA gains nothing a signed-out fetch does not.
 *
 * It is a UA string test: trivially spoofable in either direction, so it must never gate access
 * or anything a forger benefits from. `verifyBot` (beside this file) is
 * the IP-verified check for the two search crawlers we grant privileges to; this is the broad,
 * unverified net that keeps chat-client link previews and crawlers out of a usage count.
 *
 * Named agents first (their UAs do not all contain "bot"), then the generic words.
 */
const AUTOMATED_AGENT_PATTERNS: readonly RegExp[] = [
  /Discordbot/i,
  /Slackbot/i,
  /Slack-ImgProxy/i,
  /facebookexternalhit/i,
  /Facebot/i,
  /Twitterbot/i,
  /LinkedInBot/i,
  /TelegramBot/i,
  // The preview fetcher's UA STARTS with it; WhatsApp's in-app browser (a person) does not.
  /^WhatsApp\//i,
  /redditbot/i,
  /Embedly/i,
  /SkypeUriPreview/i,
  /HeadlessChrome/i,
  /\b(bot|crawler|spider|preview|scraper)\b/i,
  // `FooBot/1.0`, `Foo-Crawler;` — the product-token form. A slash or semicolon is required so
  // a device name that merely ends in "bot" (a CUBOT phone) is not caught.
  /(bot|crawler|spider)[/;]/i,
];

export function isAutomatedUserAgent(ua: string | string[] | null | undefined): boolean {
  const value = Array.isArray(ua) ? ua[0] : ua;
  if (!value) return false;
  return AUTOMATED_AGENT_PATTERNS.some((re) => re.test(value));
}

/**
 * Self-declared crawler families, for a metric label: which agents make up the automated share.
 * A fixed list, so the label's cardinality is bounded; the raw UA is never a label value.
 *
 * Matched as a case-insensitive substring of the UA; the FIRST match wins, so a UA naming two
 * entries takes the earlier one. `headlesschrome` is last so a named crawler that drives a headless
 * browser is labelled by its name. Same spoofability as `isAutomatedUserAgent`: attribution only.
 */
export const AUTOMATED_AGENT_FAMILIES = [
  'bingbot',
  'googlebot',
  'applebot',
  'yandexbot',
  'baiduspider',
  'bytespider',
  'petalbot',
  'ahrefsbot',
  'semrushbot',
  'mj12bot',
  'dotbot',
  'oai-searchbot',
  'chatgpt-user',
  'gptbot',
  'claudebot',
  'perplexitybot',
  'amazonbot',
  'meta-externalagent',
  'facebookexternalhit',
  'ccbot',
  'discordbot',
  'twitterbot',
  'headlesschrome',
] as const;

export type AutomatedAgentFamily = (typeof AUTOMATED_AGENT_FAMILIES)[number] | 'other' | 'none';

/**
 * `none` when `isAutomatedUserAgent` says the UA is not automated; otherwise the first
 * `AUTOMATED_AGENT_FAMILIES` entry the UA contains, or `other`.
 */
export function automatedAgentFamily(
  ua: string | string[] | null | undefined
): AutomatedAgentFamily {
  if (!isAutomatedUserAgent(ua)) return 'none';
  const value = (Array.isArray(ua) ? ua[0] : ua)?.toLowerCase() ?? '';
  return AUTOMATED_AGENT_FAMILIES.find((family) => value.includes(family)) ?? 'other';
}
