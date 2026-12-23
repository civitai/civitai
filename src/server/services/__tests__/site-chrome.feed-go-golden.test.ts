import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import * as devalue from 'devalue';
import { unpack } from 'msgpackr';
import superjson from 'superjson';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { REDIS_KEYS } from '~/server/redis/client';

/**
 * The feed-go port of the two page-chrome procedures `system.getLiveNow` and `system.getSiteStatus`
 * (apps/feed-go, DESIGN.md §39) is held to the fixtures in apps/feed-go/testdata/golden/site-chrome:
 * the cache-cluster value each reads and the answer at the fixture's instant. Those fixtures are
 * written by gen-site-chrome.mjs from TRANSCRIPTIONS of these services; this test runs the real
 * services (getLiveNow, getSiteStatus and the currentDot they share with the poller) over the same
 * values, so a transcription that drifts from the code fails here, and feed-go's own golden test
 * (internal/server/sitechrome_golden_test.go) holds the port to the same fixtures.
 *
 * What is faked: the cache cluster only (the fixture's string answers `redis.get`, its packed bytes,
 * decoded by msgpackr as the client decodes them, answer `redis.packed.get`; a key the fixture does not
 * hold is absent) and the clock (the fixture's instant). Each fixture imports the services afresh, so
 * getLiveNow's per-process memo never carries one fixture's value into the next.
 */

type Fixture = {
  name: string;
  procedure: 'system.getLiveNow' | 'system.getSiteStatus';
  now: string;
  redis: Record<string, { string?: string; packed?: string }>;
  expect: { superjsonBody: string; devalueBody: string };
};

const dir = path.resolve(__dirname, '../../../../apps/feed-go/testdata/golden/site-chrome');
const fixtures: Fixture[] = readdirSync(dir)
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(readFileSync(path.join(dir, f), 'utf8')));

const state = { fixture: null as unknown as Fixture, reads: [] as string[] };

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterAll(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  state.reads = [];
  redisMock.redis.get.mockReset().mockImplementation(async (key: string) => {
    state.reads.push(`get ${key}`);
    return state.fixture.redis[key]?.string ?? null;
  });
  redisMock.redis.packed.get.mockReset().mockImplementation(async (key: string) => {
    state.reads.push(`packed.get ${key}`);
    const packed = state.fixture.redis[key]?.packed;
    return packed ? unpack(Buffer.from(packed, 'base64')) : null;
  });
});

async function answer(fixture: Fixture) {
  vi.resetModules();
  if (fixture.procedure === 'system.getLiveNow') {
    const { getLiveNow } = await import('~/server/services/system-cache');
    return getLiveNow();
  }
  const { getSiteStatus } = await import('~/server/services/site-status.service');
  return getSiteStatus();
}

describe('feed-go site-chrome golden: the services over each fixture', () => {
  it('finds the fixtures for both procedures, and the keys are the app keys', () => {
    expect(
      fixtures.filter((f) => f.procedure === 'system.getLiveNow').length
    ).toBeGreaterThanOrEqual(4);
    expect(
      fixtures.filter((f) => f.procedure === 'system.getSiteStatus').length
    ).toBeGreaterThanOrEqual(6);
    // The fixtures (and feed-go's sitechrome.LiveNowKey / SiteStatusKey) name these keys.
    expect(REDIS_KEYS.LIVE_NOW).toBe('live-now');
    expect(REDIS_KEYS.SITE_STATUS).toBe('site-status');
  });

  for (const fixture of fixtures) {
    it(`${fixture.name}: Node's read and answer`, async () => {
      state.fixture = fixture;
      vi.setSystemTime(new Date(fixture.now));
      const result = await answer(fixture);
      expect(state.reads).toEqual(
        fixture.procedure === 'system.getLiveNow'
          ? [`get ${REDIS_KEYS.LIVE_NOW}`]
          : [`packed.get ${REDIS_KEYS.SITE_STATUS}`]
      );
      expect(JSON.stringify({ result: { data: superjson.serialize(result) } })).toBe(
        fixture.expect.superjsonBody
      );
      expect(JSON.stringify({ result: { data: devalue.stringify(result) } })).toBe(
        fixture.expect.devalueBody
      );
    });
  }
});
