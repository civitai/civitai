import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import '~/__tests__/mocks/logging.mock';
import '~/__tests__/mocks/redis.mock';
import {
  CLIENT_WINDOW_SECONDS,
  clientWindow,
  clientWindowKey,
} from '~/server/auth/client-address-window';
import { REDIS_KEYS } from '~/server/redis/client';

/**
 * The Go feed service records the API-key client signals for the requests it answers, which this app
 * never sees (apps/feed-go/internal/auth/clientsignal.go, FEED_GO_RECORD_API_KEY_CLIENT_SIGNAL). Both
 * sides add to the same windows on the cache cluster, so they must build byte-identical keys.
 *
 * apps/feed-go/testdata/api-key-client-signal/cases.json holds hand-written literal keys (never
 * generated from either side). This test holds the REAL clientWindow / clientWindowKey / REDIS_KEYS to
 * them; clientsignal_test.go holds the Go builders to the same file. A change on either side that
 * moves a key fails on that side.
 */

type Case = {
  name: string;
  headers: Record<string, string>;
  nowMs: number;
  apiKeyId: number;
  /** The multi-account signal's own window (API_KEY_CLIENT_ACCOUNTS_WINDOW_SECONDS), when set. */
  accountsWindowSeconds?: number;
  ip: string | null;
  window?: number;
  accountsWindow?: number;
  accountsKey?: string;
  rejectionsKey?: string;
  reportedKey?: string;
};
type Fixture = {
  prefixes: {
    API_KEY_CLIENT_ACCOUNTS: string;
    PRIVILEGED_ROUTE_REJECTIONS: string;
    API_KEY_REJECTED_CLIENT_REPORTED: string;
  };
  windowSeconds: number;
  cases: Case[];
};

const fixture: Fixture = JSON.parse(
  readFileSync(
    join(process.cwd(), 'apps/feed-go/testdata/api-key-client-signal/cases.json'),
    'utf8'
  )
);

describe('API-key client signal keys: this app and feed-go build the same strings', () => {
  it('reads a fixture with both kinds of case', () => {
    // A filter that matched nothing would pass every loop below.
    expect(fixture.cases.filter((c) => c.ip !== null).length).toBe(13);
    expect(fixture.cases.filter((c) => c.accountsWindowSeconds !== undefined).length).toBe(2);
    expect(fixture.cases.filter((c) => c.ip === null).length).toBe(7);
  });

  it('uses the key prefixes and window the fixture pins', () => {
    expect(REDIS_KEYS.CACHES.API_KEY_CLIENT_ACCOUNTS).toBe(
      fixture.prefixes.API_KEY_CLIENT_ACCOUNTS
    );
    expect(REDIS_KEYS.CACHES.PRIVILEGED_ROUTE_REJECTIONS).toBe(
      fixture.prefixes.PRIVILEGED_ROUTE_REJECTIONS
    );
    expect(REDIS_KEYS.CACHES.API_KEY_REJECTED_CLIENT_REPORTED).toBe(
      fixture.prefixes.API_KEY_REJECTED_CLIENT_REPORTED
    );
    expect(CLIENT_WINDOW_SECONDS).toBe(fixture.windowSeconds);
  });

  for (const c of fixture.cases) {
    it(c.name, () => {
      const client = clientWindow({ headers: c.headers, socket: {} }, c.nowMs);
      if (c.ip === null) {
        expect(client).toBeNull();
        return;
      }
      expect(client).toEqual({ ip: c.ip, window: c.window });
      if (!client) return;
      // The multi-account signal's window: its own length when configured (api-key-client-accounts.ts).
      const accounts = clientWindow(
        { headers: c.headers, socket: {} },
        c.nowMs,
        c.accountsWindowSeconds ?? CLIENT_WINDOW_SECONDS
      );
      expect(accounts).toEqual({ ip: c.ip, window: c.accountsWindow ?? c.window });
      if (!accounts) return;
      expect(clientWindowKey(REDIS_KEYS.CACHES.API_KEY_CLIENT_ACCOUNTS, accounts)).toBe(
        c.accountsKey
      );
      expect(clientWindowKey(REDIS_KEYS.CACHES.PRIVILEGED_ROUTE_REJECTIONS, client)).toBe(
        c.rejectionsKey
      );
      expect(
        clientWindowKey(REDIS_KEYS.CACHES.API_KEY_REJECTED_CLIENT_REPORTED, client, c.apiKeyId)
      ).toBe(c.reportedKey);
    });
  }
});
