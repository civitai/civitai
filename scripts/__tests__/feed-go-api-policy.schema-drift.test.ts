import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  buildFeedGoApiPolicy,
  FEED_GO_API_POLICY_PATH,
  renderFeedGoApiPolicy,
} from '../feed-go-api-policy';

// The Go feed service's public route reads its region block list and crawler user agents from this
// committed file; a change to DEFAULT_REGION_BLOCK_CONFIG or BOT_UA_PATTERNS must regenerate it, or the
// Go service serves a feed where the app answers 451, or answers a crawler as a plain visitor.
describe('apps/feed-go apipolicy.json', () => {
  it('is what the Node policy modules hold today (regenerate: pnpm exec tsx scripts/feed-go-api-policy.ts)', () => {
    expect(readFileSync(FEED_GO_API_POLICY_PATH, 'utf8')).toBe(renderFeedGoApiPolicy());
  });

  // Positive control: the file is built from the modules, so known facts must be in it, pinned as
  // literals.
  it('holds the facts the Go route reads', () => {
    const policy = buildFeedGoApiPolicy();
    expect(policy.regionBlockDefault).toContainEqual({ region: 'GB', effectiveDate: '2025-07-24' });
    expect(policy.privateCacheControl).toBe('max-age=0, private, no-cache');
    expect(policy.botUserAgentPatterns.map((p) => p.name)).toEqual(['bingbot', 'googlebot']);
    const google = policy.botUserAgentPatterns.find((p) => p.name === 'googlebot');
    expect(google?.ignoreCase).toBe(true);
    expect(
      new RegExp(google?.source ?? '$^', 'i').test('Mozilla/5.0 (compatible; googlebot/2.1)')
    ).toBe(true);
    // The crawlers in the order verifyBot tries them, each with ranges, and the app's own decision for
    // a known in-range and a known out-of-range address (FEED_GO_SERVE_CRAWLERS decides from these).
    expect(policy.verifiedBots.map((b) => b.name)).toEqual(['googlebot', 'bingbot']);
    expect(policy.verifiedBots.find((b) => b.name === 'googlebot')?.cidrs).toContain(
      '192.178.4.0/27'
    );
    expect(policy.verifiedBots.find((b) => b.name === 'bingbot')?.cidrs).toContain(
      '157.55.39.0/24'
    );
    const botFor = (ip: string) =>
      policy.verifiedBotCases.find(
        (c) =>
          c.headers['cf-connecting-ip'] === ip && c.headers['user-agent']?.includes('Googlebot/')
      )?.bot;
    expect(botFor('34.22.85.31')).toBe('googlebot');
    expect(botFor('34.22.85.32')).toBe(null);
    // The 451 the Go route writes for a blocked region (FEED_GO_ANSWER_REGION_BLOCKED), pinned as
    // literals so a change to the app's 451 is a deliberate edit here too.
    expect(policy.regionBlockResponse).toEqual({
      status: 451,
      contentType: 'application/json',
      body: '{"error":"Access to this service is not available in your region due to legal restrictions.","code":"REGION_BLOCKED"}',
    });
  });
});
