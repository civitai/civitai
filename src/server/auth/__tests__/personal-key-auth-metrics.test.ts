import { describe, expect, it } from 'vitest';
import '~/__tests__/mocks/logging.mock';
import '~/__tests__/mocks/redis.mock';
import {
  createPersonalKeyAuthRecorder,
  type PersonalKeyAuthLabels,
} from '~/server/auth/personal-key-auth-metrics';

// The recorder recordPersonalApiKeyAuthentication calls (personal-key-auth-metrics.ts). The
// classification it labels with is held to the feed-go fixture in
// personal-key-auth-metrics.feed-go-parity.test.ts.

// 2025-12-10T23:59:59.999Z, and the next UTC day's first millisecond.
const DAY1_MS = 1765411199999;
const DAY1 = '2025-12-10';
const DAY2_MS = 1765411200000;
const DAY2 = '2025-12-11';
const KEYS_PREFIX = 'caches:personal-key-query-keys';
const USERS_PREFIX = 'caches:personal-key-query-users';
const TTL_SECONDS = 259200;

describe('createPersonalKeyAuthRecorder', () => {
  const NOW = DAY1_MS;
  const DAY = DAY1;
  const LEGACY = '0123456789abcdef0123456789abcdef';

  type SetupOptions = {
    enabled?: boolean;
    /** What each write answers (default: landed). */
    write?: () => Promise<boolean>;
    seenCapacity?: number;
    maxInFlight?: number;
  };

  function setup({ enabled = true, write, seenCapacity, maxInFlight }: SetupOptions = {}) {
    const counts: PersonalKeyAuthLabels[] = [];
    const adds: [string, string, number][] = [];
    const clock = { now: NOW };
    const record = createPersonalKeyAuthRecorder({
      enabled: () => enabled,
      count: (labels) => counts.push(labels),
      addToDay: (key, member, ttl) => {
        adds.push([key, member, ttl]);
        return write ? write() : Promise.resolve(true);
      },
      now: () => clock.now,
      seenCapacity,
      maxInFlight,
    });
    return { record, counts, adds, clock };
  }

  const queryReq = () => ({ url: `/api/download/models/1?token=${LEGACY}`, headers: {} });
  /** Lets the recorder's write callbacks (then/finally) run. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  const who = { userId: 501, apiKeyId: 77 };

  it('counts a header key and writes no HyperLogLog', () => {
    const { record, counts, adds } = setup();
    record(
      {
        url: '/api/v1/models',
        headers: { authorization: `Bearer ${LEGACY}`, 'user-agent': 'curl/8.5.0' },
      },
      who
    );
    expect(counts).toEqual([
      { transport: 'header', key_format: 'legacy32hex', route_group: 'api_v1', ua_family: 'curl' },
    ]);
    expect(adds).toEqual([]);
  });

  it('counts a query key and adds its key id and user id to the day', () => {
    const { record, counts, adds } = setup();
    record(
      {
        url: `/api/download/models/1?token=${LEGACY}`,
        headers: { 'user-agent': 'SwarmUI/0.9' },
      },
      who
    );
    expect(counts).toEqual([
      {
        transport: 'query',
        key_format: 'legacy32hex',
        route_group: 'download',
        ua_family: 'swarmui',
      },
    ]);
    expect(adds).toEqual([
      [`${KEYS_PREFIX}:${DAY}`, '77', TTL_SECONDS],
      [`${USERS_PREFIX}:${DAY}`, '501', TTL_SECONDS],
    ]);
  });

  it('labels by the credential the caller authenticated, not a re-read of the request', () => {
    const { record, counts } = setup();
    record({ url: '/api/v1/models', headers: {} }, who, { token: LEGACY, transport: 'query' });
    expect(counts.map((c) => [c.transport, c.key_format])).toEqual([['query', 'legacy32hex']]);
  });

  it('counts one request once, however many lookups it makes', () => {
    const { record, counts, adds } = setup();
    const req = { url: `/api/download/models/1?token=${LEGACY}`, headers: {} };
    record(req, who);
    record(req, who);
    expect(counts.length).toBe(1);
    expect(adds.length).toBe(2);
  });

  it('records nothing with the flag off', () => {
    const { record, counts, adds } = setup({ enabled: false });
    record({ url: `/api/download/models/1?token=${LEGACY}`, headers: {} }, who);
    expect(counts).toEqual([]);
    expect(adds).toEqual([]);
  });

  it('never throws, even when the store write fails', () => {
    const failing = createPersonalKeyAuthRecorder({
      enabled: () => true,
      count: () => undefined,
      addToDay: () => Promise.reject(new Error('down')),
      now: () => NOW,
    });
    expect(() => failing(queryReq(), who)).not.toThrow();
  });

  it('labels a double-space Bearer header by the token that authenticated', () => {
    // withBlockScope, the blocks endpoints and the moderator endpoints authenticate
    // `authorization.slice('bearer '.length).trim()` and pass that token; split(' ')[1] reads ''.
    const { record, counts } = setup();
    const req = () => ({
      url: '/api/v1/blocks/submit-version',
      headers: { authorization: `Bearer  ${LEGACY}` },
    });
    record(req(), who, { token: LEGACY, transport: 'header' });
    record(req(), who);
    expect(counts.map((c) => c.key_format)).toEqual(['legacy32hex', 'other']);
  });

  it('writes a member once per day per process, and again the next day', async () => {
    const { record, adds, clock } = setup();
    record(queryReq(), who);
    await settle();
    record(queryReq(), who);
    record(queryReq(), { userId: 501, apiKeyId: 78 });
    await settle();
    expect(adds.map(([key, member]) => [key.split(':').at(-2), member])).toEqual([
      ['personal-key-query-keys', '77'],
      ['personal-key-query-users', '501'],
      ['personal-key-query-keys', '78'],
    ]);
    clock.now = DAY2_MS;
    record(queryReq(), who);
    await settle();
    expect(adds.slice(3).map(([key, member]) => [key, member])).toEqual([
      [`${KEYS_PREFIX}:${DAY2}`, '77'],
      [`${USERS_PREFIX}:${DAY2}`, '501'],
    ]);
  });

  it('writes a member again when its write did not land', async () => {
    const { record, adds } = setup({ write: () => Promise.resolve(false) });
    record(queryReq(), who);
    await settle();
    record(queryReq(), who);
    await settle();
    expect(adds.length).toBe(4);
  });

  it('forgets the least recently used member past its capacity', async () => {
    const { record, adds } = setup({ seenCapacity: 2 });
    record(queryReq(), { userId: 9, apiKeyId: 1 }); // holds k1, u9
    record(queryReq(), { userId: 9, apiKeyId: 2 }); // adds k2, drops k1; u9 used again
    record(queryReq(), { userId: 9, apiKeyId: 1 }); // k1 again: written; u9 still held
    await settle();
    expect(adds.map(([, member]) => member)).toEqual(['1', '9', '2', '1']);
  });

  it('runs at most maxInFlight writes at once and drops the rest', async () => {
    const pending: ((landed: boolean) => void)[] = [];
    const { record, adds } = setup({
      maxInFlight: 3,
      write: () => new Promise<boolean>((resolve) => pending.push(resolve)),
    });
    record(queryReq(), { userId: 1, apiKeyId: 11 });
    record(queryReq(), { userId: 2, apiKeyId: 12 });
    expect(adds.map(([, member]) => member)).toEqual(['11', '1', '12']);
    for (const resolve of pending) resolve(true);
    await settle();
    // The dropped member was never claimed, so the next request writes it.
    record(queryReq(), { userId: 2, apiKeyId: 12 });
    expect(adds.map(([, member]) => member)).toEqual(['11', '1', '12', '2']);
  });
});
