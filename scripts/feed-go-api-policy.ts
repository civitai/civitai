/**
 * The API request policy facts the Go feed service's public route reads (apps/feed-go, DESIGN.md §6.2),
 * taken from the modules `applyApiRequestPolicy` (src/server/middleware/api-request-policy.ts) uses:
 *
 *   - `regionBlockDefault`: DEFAULT_REGION_BLOCK_CONFIG, the region block list in force when
 *     REGION_BLOCK_CONFIG is unset (the Go service reads that same variable first, as the app does).
 *   - `botUserAgentPatterns`: the user-agent patterns `verifyBot` requires before it checks the IP
 *     ranges. With FEED_GO_SERVE_CRAWLERS off, a request matching one goes to the app.
 *   - `verifiedBots`: each crawler `verifyBot` names, in the order it tries them (the first pattern
 *     that matches decides: an address outside that crawler's ranges is no crawler, whatever the other
 *     patterns say), with its published ranges as `parsePrefixes` reads them (`ipv4Prefix ??
 *     ipv6Prefix`, file order). With FEED_GO_SERVE_CRAWLERS on, the Go service decides the
 *     verified-crawler header on the tRPC feeds itself, from these.
 *   - `verifiedBotCases`: request headers and the crawler `resolveVerifiedBotHeader` decides for them
 *     on a tRPC path, computed here by the app's own function, so the Go service's decision is tested
 *     against the app's answers rather than a transcription (`apipolicy.TestVerifiedBotCases`). A change
 *     to that decision (another header it requires, another range) changes this file, so the drift test
 *     fails until it is regenerated, and the Go test fails until the Go side is ported too.
 *   - `privateCacheControl`: PRIVATE_CACHE_CONTROL, the default Cache-Control of an API response.
 *   - `regionBlockResponse`: API_REGION_BLOCK, the 451 (status, Content-Type, body) every API path
 *     answers a blocked region with. With FEED_GO_ANSWER_REGION_BLOCKED on, the Go service writes it
 *     itself instead of handing the request to the app, so the bytes must be the app's own.
 *
 * Writes apps/feed-go/internal/apipolicy/apipolicy.json:
 *
 *   pnpm exec tsx scripts/feed-go-api-policy.ts
 *
 * `scripts/__tests__/feed-go-api-policy.schema-drift.test.ts` fails when the committed file differs from this
 * output, so the Go side cannot drift from the lists it mirrors.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { API_REGION_BLOCK, resolveVerifiedBotHeader } from '~/server/middleware/api-request-policy';
import { PRIVATE_CACHE_CONTROL } from '~/server/middleware/middleware-utils';
import {
  BOT_PREFIX_ENTRIES,
  BOT_UA_PATTERNS,
  type VerifiedBot,
} from '~/server/utils/bot-detection/verify-bot';
import { DEFAULT_REGION_BLOCK_CONFIG } from '~/server/utils/region-blocking';

export const FEED_GO_API_POLICY_PATH = join(
  __dirname,
  '..',
  'apps/feed-go/internal/apipolicy/apipolicy.json'
);

const GOOGLEBOT_UA = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
const BINGBOT_UA = 'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)';
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0 Safari/537.36';

// The requests whose crawler the app's decision is recorded for: in and out of each crawler's ranges
// (both ends of a range and one past it), each address form verifyBot parses (IPv6 compressed, full,
// upper case, with a zone, IPv4-mapped; an IPv4 with an empty part, which Number reads as 0), the
// first-pattern-decides rule, the cf-connecting-ip / x-forwarded-for precedence, and a spoofed header.
const VERIFIED_BOT_CASE_HEADERS: Record<string, string>[] = [
  { 'user-agent': GOOGLEBOT_UA, 'cf-connecting-ip': '34.22.85.0' },
  { 'user-agent': GOOGLEBOT_UA, 'cf-connecting-ip': '34.22.85.31' },
  { 'user-agent': GOOGLEBOT_UA, 'cf-connecting-ip': '34.22.85.32' },
  { 'user-agent': GOOGLEBOT_UA, 'cf-connecting-ip': '108.177.2.5' },
  { 'user-agent': GOOGLEBOT_UA, 'cf-connecting-ip': '2001:4860:4801:10::1' },
  { 'user-agent': GOOGLEBOT_UA, 'cf-connecting-ip': '2001:4860:4801:10:ffff:ffff:ffff:ffff' },
  { 'user-agent': GOOGLEBOT_UA, 'cf-connecting-ip': '2001:4860:4801:11::1' },
  { 'user-agent': GOOGLEBOT_UA, 'cf-connecting-ip': '2001:4860:4801:0010:0000:0000:0000:0001' },
  { 'user-agent': GOOGLEBOT_UA, 'cf-connecting-ip': '2001:4860:4801:10::ABCD' },
  { 'user-agent': GOOGLEBOT_UA, 'cf-connecting-ip': '2001:4860:4801:10::1%eth0' },
  { 'user-agent': GOOGLEBOT_UA, 'cf-connecting-ip': '::ffff:192.178.4.1' },
  { 'user-agent': GOOGLEBOT_UA, 'cf-connecting-ip': '2001:4860:4801:10::1::2' },
  { 'user-agent': GOOGLEBOT_UA, 'cf-connecting-ip': '192.178.4.' },
  { 'user-agent': GOOGLEBOT_UA, 'cf-connecting-ip': '192.178.4' },
  { 'user-agent': GOOGLEBOT_UA, 'cf-connecting-ip': '192.178.4.256' },
  { 'user-agent': GOOGLEBOT_UA, 'cf-connecting-ip': '157.55.39.7' },
  { 'user-agent': BINGBOT_UA, 'cf-connecting-ip': '157.55.39.7' },
  { 'user-agent': BINGBOT_UA, 'cf-connecting-ip': '192.178.4.1' },
  { 'user-agent': 'Googlebot bingbot', 'cf-connecting-ip': '157.55.39.7' },
  { 'user-agent': 'Googlebot bingbot', 'cf-connecting-ip': '192.178.4.1' },
  { 'user-agent': 'adsbot-google', 'cf-connecting-ip': '192.178.4.1' },
  { 'user-agent': GOOGLEBOT_UA, 'x-forwarded-for': ' 192.178.4.1 , 203.0.113.9' },
  { 'user-agent': GOOGLEBOT_UA, 'x-forwarded-for': '203.0.113.9, 192.178.4.1' },
  {
    'user-agent': GOOGLEBOT_UA,
    'cf-connecting-ip': '203.0.113.9',
    'x-forwarded-for': '192.178.4.1',
  },
  { 'user-agent': GOOGLEBOT_UA, 'cf-connecting-ip': '', 'x-forwarded-for': '192.178.4.1' },
  { 'user-agent': BROWSER_UA, 'cf-connecting-ip': '192.178.4.1' },
  {
    'user-agent': BROWSER_UA,
    'cf-connecting-ip': '192.178.4.1',
    'x-civitai-verified-bot': 'googlebot',
  },
  {
    'user-agent': GOOGLEBOT_UA,
    'cf-connecting-ip': '203.0.113.9',
    'x-civitai-verified-bot': 'googlebot',
  },
];

function buildVerifiedBotCases() {
  // verify-bot.ts treats BOT_TEST_IPS as googlebot outside production; the Go service follows the
  // production app, so the cases must be computed without it.
  if (process.env.BOT_TEST_IPS)
    throw new Error('unset BOT_TEST_IPS to build the verified-bot cases');
  return VERIFIED_BOT_CASE_HEADERS.map((headers) => {
    const change = resolveVerifiedBotHeader('/api/trpc/image.getInfinite', (name) => headers[name]);
    return { headers, bot: change && 'set' in change ? change.set : null };
  });
}

export function buildFeedGoApiPolicy() {
  return {
    regionBlockDefault: DEFAULT_REGION_BLOCK_CONFIG.map(({ region, effectiveDate }) => ({
      region,
      effectiveDate,
    })),
    botUserAgentPatterns: Object.entries(BOT_UA_PATTERNS)
      .map(([name, re]) => {
        // Go's RE2 reads these as written; only the case-insensitive flag is carried over, so any
        // other flag must be ported deliberately rather than dropped here.
        if (re.flags.replace('i', '') !== '') {
          throw new Error(`bot pattern ${name} has flags ${re.flags}: only "i" is handed to Go`);
        }
        return { name, source: re.source, ignoreCase: re.flags.includes('i') };
      })
      .sort((a, b) => a.name.localeCompare(b.name)),
    verifiedBots: (Object.keys(BOT_UA_PATTERNS) as VerifiedBot[]).map((name) => ({
      name,
      cidrs: BOT_PREFIX_ENTRIES[name].flatMap((entry) => {
        const cidr = entry.ipv4Prefix ?? entry.ipv6Prefix;
        return cidr ? [cidr] : [];
      }),
    })),
    verifiedBotCases: buildVerifiedBotCases(),
    privateCacheControl: PRIVATE_CACHE_CONTROL,
    regionBlockResponse: {
      status: API_REGION_BLOCK.status,
      contentType: API_REGION_BLOCK.contentType,
      body: API_REGION_BLOCK.body,
    },
  };
}

export function renderFeedGoApiPolicy() {
  return JSON.stringify(buildFeedGoApiPolicy(), null, 2) + '\n';
}

if (process.argv[1]?.endsWith('feed-go-api-policy.ts')) {
  writeFileSync(FEED_GO_API_POLICY_PATH, renderFeedGoApiPolicy());
  console.log(`wrote ${FEED_GO_API_POLICY_PATH}`);
}
