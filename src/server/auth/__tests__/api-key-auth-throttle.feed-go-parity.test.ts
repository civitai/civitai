import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import '~/__tests__/mocks/logging.mock';
import '~/__tests__/mocks/redis.mock';
import {
  API_KEY_AUTH_THROTTLED_MESSAGE,
  cooldownKey,
  failureKey,
  failureWindow,
  isApiKeyCredential,
  throttleSources,
} from '~/server/auth/api-key-auth-throttle';
import { FLIPT_FEATURE_FLAGS } from '~/server/flipt/client';
import { REDIS_KEYS } from '~/server/redis/client';

/**
 * The Go feed service applies the failed-API-key-authentication throttle to the requests it answers
 * (apps/feed-go/internal/auth/keythrottle.go). Both services count into and read the same keys on the
 * cache cluster, so a source over its limit on either side is throttled on both: they must derive the
 * same sources and build byte-identical keys.
 *
 * apps/feed-go/testdata/api-key-auth-throttle/cases.json holds hand-written literal expectations
 * (never generated from either side). This test holds the REAL throttleSources / failureWindow /
 * failureKey / cooldownKey / isApiKeyCredential / REDIS_KEYS to them; keythrottle_test.go holds the Go
 * side to the same file. A change on either side that moves a key fails on that side.
 */

type Source = { bucket: 'ip' | 'net'; id: string; failureKey: string; cooldownKey: string };
type Case = {
  name: string;
  headers: Record<string, string>;
  nowMs: number;
  windowSeconds: number;
  window?: number;
  sources: Source[];
};
type Fixture = {
  prefixes: { API_KEY_AUTH_FAILURES: string; API_KEY_AUTH_COOLDOWN: string };
  flag: string;
  message: string;
  credentials: { token: string; apiKey: boolean }[];
  cases: Case[];
};

const fixture: Fixture = JSON.parse(
  readFileSync(
    join(process.cwd(), 'apps/feed-go/testdata/api-key-auth-throttle/cases.json'),
    'utf8'
  )
);

describe('failed-API-key throttle keys: this app and feed-go build the same strings', () => {
  it('reads a fixture with every kind of case', () => {
    // A filter that matched nothing would pass every loop below.
    expect(fixture.cases.filter((c) => c.sources.length === 2).length).toBe(11);
    expect(fixture.cases.filter((c) => c.sources.length === 0).length).toBe(4);
    expect(fixture.credentials.length).toBe(5);
  });

  it('uses the key prefixes, flag and message the fixture pins', () => {
    expect(REDIS_KEYS.CACHES.API_KEY_AUTH_FAILURES).toBe(fixture.prefixes.API_KEY_AUTH_FAILURES);
    expect(REDIS_KEYS.CACHES.API_KEY_AUTH_COOLDOWN).toBe(fixture.prefixes.API_KEY_AUTH_COOLDOWN);
    expect(FLIPT_FEATURE_FLAGS.API_KEY_AUTH_THROTTLE).toBe(fixture.flag);
    expect(API_KEY_AUTH_THROTTLED_MESSAGE).toBe(fixture.message);
  });

  for (const c of fixture.credentials) {
    it(`credential ${JSON.stringify(c.token)}`, () => {
      expect(isApiKeyCredential(c.token)).toBe(c.apiKey);
    });
  }

  for (const c of fixture.cases) {
    it(c.name, () => {
      const sources = throttleSources({ headers: c.headers, socket: {} });
      expect(sources).toEqual(c.sources.map(({ bucket, id }) => ({ bucket, id })));
      if (c.sources.length === 0) return;
      const window = failureWindow(c.nowMs, c.windowSeconds);
      expect(window).toBe(c.window);
      for (const [i, source] of sources.entries()) {
        expect(failureKey(source, window)).toBe(c.sources[i].failureKey);
        expect(cooldownKey(source)).toBe(c.sources[i].cooldownKey);
      }
    });
  }
});
