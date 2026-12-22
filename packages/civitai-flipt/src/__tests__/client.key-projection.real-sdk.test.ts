import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFliptClient } from '../client';

// `projectEvalCacheKeys`: a boolean flag's eval-cache entry keyed on the inputs its rollouts read.
// The REAL SDK and wasm engine against a real HTTP server; engine calls are counted by spying on the
// SDK client's `evaluateBoolean`, which the package calls once per cache miss.

const SNAPSHOT_PATH = '/internal/v1/evaluation/snapshot/namespace/default';

const constraint = (property: string, operator: string, value: string) => ({
  type: 'STRING_CONSTRAINT_COMPARISON_TYPE',
  property,
  operator,
  value,
});
const segment = (key: string, matchType: string, constraints: unknown[]) => ({
  key,
  name: '',
  description: '',
  matchType,
  constraints,
});
const segmentRollout = (value: boolean, segments: unknown[]) => ({
  type: 'SEGMENT_ROLLOUT_TYPE',
  rank: 1,
  segment: { value, segmentOperator: 'OR_SEGMENT_OPERATOR', segments },
});
const flag = (key: string, enabled: boolean, rollouts: unknown[] = []) => ({
  key,
  name: '',
  description: '',
  enabled,
  type: 'BOOLEAN_FLAG_TYPE',
  rules: [],
  rollouts,
});

const moderators = segment('moderators', 'ANY_SEGMENT_MATCH_TYPE', [
  constraint('isModerator', 'eq', 'true'),
  constraint('userId', 'isoneof', '["7", "8"]'),
]);
const signedIn = segment('signed-in', 'ALL_SEGMENT_MATCH_TYPE', [
  constraint('isLoggedIn', 'eq', 'true'),
]);

const FLAGS = [
  flag('everyone-on', true),
  flag('everyone-off', false),
  flag('signed-in-only', false, [segmentRollout(true, [signedIn])]),
  // `neq` matches a context whose `isLoggedIn` is anything but "true", missing included.
  flag('not-signed-in', false, [
    segmentRollout(true, [
      segment('not-signed-in', 'ALL_SEGMENT_MATCH_TYPE', [constraint('isLoggedIn', 'neq', 'true')]),
    ]),
  ]),
  flag('mods-or-listed', false, [segmentRollout(true, [moderators])]),
  flag('half', false, [
    { type: 'THRESHOLD_ROLLOUT_TYPE', rank: 1, threshold: { percentage: 50, value: true } },
  ]),
  flag('entity-listed', false, [
    segmentRollout(true, [
      segment('entities', 'ANY_SEGMENT_MATCH_TYPE', [
        {
          type: 'ENTITY_ID_CONSTRAINT_COMPARISON_TYPE',
          property: '',
          operator: 'isoneof',
          value: '["3", "4"]',
        },
      ]),
    ]),
  ]),
  // Typed as a segment rollout (with no segments) but carrying a threshold: the engine evaluates
  // the threshold, so the answer is per entity.
  flag('segment-typed-threshold', false, [
    {
      type: 'SEGMENT_ROLLOUT_TYPE',
      rank: 1,
      segment: { value: true, segmentOperator: 'OR_SEGMENT_OPERATOR', segments: [] },
      threshold: { percentage: 50, value: true },
    },
  ]),
  flag('projection-gate', true),
];
const state = (flags: unknown[] = FLAGS) => ({ namespace: { key: 'default' }, flags });

const servers: Server[] = [];
const clients: { getClientSync(): { close(): void } | null }[] = [];

afterEach(async () => {
  for (const c of clients.splice(0)) c.getClientSync()?.close();
  await Promise.all(
    servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve())))
  );
});

async function fliptServer(initial: unknown) {
  const served = { body: initial, etag: '"v1"' };
  const server = createServer((req, res) => {
    if (req.url !== SNAPSHOT_PATH) return void res.writeHead(404).end('{}');
    if (req.headers['if-none-match'] === served.etag) {
      return void res.writeHead(304, { etag: served.etag }).end();
    }
    res.writeHead(200, { 'content-type': 'application/json', etag: served.etag });
    res.end(JSON.stringify(served.body));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, served };
}

type Options = Parameters<typeof createFliptClient>[0];

async function client(url: string, options: Options = {}) {
  const flipt = createFliptClient({
    url,
    clientToken: 'token',
    environment: 'test-env',
    localOverrides: {},
    log: () => {},
    onInitError: () => {},
    evalCacheTtlMs: 60_000,
    evalCacheMaxEntries: 10_000,
    ...options,
  });
  clients.push(flipt);
  await flipt.ensureInitialized();
  const sdk = flipt.getClientSync();
  if (!sdk) throw new Error('client did not initialize');
  const engineCalls = vi.spyOn(sdk, 'evaluateBoolean');
  return { flipt, engineCalls };
}

/** A context as the monolith builds it: frozen, every user property present. */
const userContext = (id: number, extra: Record<string, string> = {}) =>
  Object.freeze({
    userId: String(id),
    isModerator: 'false',
    tier: id % 2 ? 'free' : 'gold',
    isLoggedIn: 'true',
    isMember: id % 2 ? 'false' : 'true',
    isEarlyAdopter: 'false',
    appBuilderApproved: 'false',
    ...extra,
  });
const anonContext = Object.freeze({ isLoggedIn: 'false' });

const on = () => true;

describe('projectEvalCacheKeys', () => {
  it('on: a flag with no rollouts runs the engine once for every user, and a segment flag once per value it reads', async () => {
    const { url } = await fliptServer(state());
    const { flipt, engineCalls } = await client(url, { projectEvalCacheKeys: on });

    for (let id = 1; id <= 5; id++) {
      expect(flipt.isEnabledSync('everyone-on', String(id), userContext(id))).toBe(true);
    }
    expect(engineCalls).toHaveBeenCalledTimes(1);

    engineCalls.mockClear();
    for (let id = 1; id <= 5; id++) {
      expect(flipt.isEnabledSync('signed-in-only', String(id), userContext(id))).toBe(true);
    }
    expect(flipt.isEnabledSync('signed-in-only', 'anonymous', anonContext)).toBe(false);
    expect(flipt.isEnabledSync('signed-in-only', 'anonymous', anonContext)).toBe(false);
    expect(engineCalls).toHaveBeenCalledTimes(2);
  });

  it('off, or not passed: every user is its own entry, as before', async () => {
    const { url } = await fliptServer(state());
    for (const options of [{ projectEvalCacheKeys: () => false }, {}] as Options[]) {
      const { flipt, engineCalls } = await client(url, options);
      for (let id = 1; id <= 5; id++) {
        expect(flipt.isEnabledSync('everyone-on', String(id), userContext(id))).toBe(true);
      }
      expect(engineCalls).toHaveBeenCalledTimes(5);
    }
  });

  it('on: a flag that reads the entity (percentage, entity-id constraint) stays one entry per entity', async () => {
    const { url } = await fliptServer(state());
    const { flipt, engineCalls } = await client(url, { projectEvalCacheKeys: on });
    for (const key of ['half', 'entity-listed']) {
      engineCalls.mockClear();
      for (let id = 1; id <= 4; id++) flipt.isEnabledSync(key, String(id), userContext(id));
      expect(engineCalls).toHaveBeenCalledTimes(4);
    }
  });

  it('on: every answer equals the engine evaluated uncached, across flags, users, entities and contexts', async () => {
    const { url } = await fliptServer(state());
    const { flipt } = await client(url, { projectEvalCacheKeys: on });
    const { flipt: reference } = await client(url, { evalCacheTtlMs: 0 });

    const cases: [string, Record<string, string>][] = [['anonymous', anonContext]];
    for (let id = 1; id <= 12; id++) {
      cases.push([String(id), userContext(id)]);
      cases.push([String(id), userContext(id, { isModerator: 'true' })]);
      // Not frozen, and with a property no flag reads.
      cases.push([String(id), { ...userContext(id), domain: 'green' }]);
    }
    // A context missing a property a flag reads, and one carrying it empty.
    cases.push(['9', { userId: '9' }], ['9', { userId: '9', isLoggedIn: '' }]);

    let positives = 0;
    let compared = 0;
    for (const pass of [1, 2]) {
      for (const { key } of FLAGS) {
        for (const [entityId, context] of cases) {
          const expected = reference.isEnabledSync(key, entityId, context);
          expect([
            key,
            entityId,
            context,
            pass,
            flipt.isEnabledSync(key, entityId, context),
          ]).toEqual([key, entityId, context, pass, expected]);
          compared++;
          if (expected) positives++;
        }
      }
    }
    // POSITIVE CONTROL: both answers occur, so an always-false or always-true client cannot pass.
    expect(positives).toBeGreaterThan(0);
    expect(positives).toBeLessThan(compared);
  });

  it('on: after a new snapshot, no answer is served from an entry computed against the old one', async () => {
    const server = await fliptServer(state());
    const { flipt, engineCalls } = await client(server.url, { projectEvalCacheKeys: on });
    expect(flipt.isEnabledSync('everyone-on', '1', userContext(1))).toBe(true);

    // The same key, now off for everyone but moderators.
    server.served.body = state([flag('everyone-on', false, [segmentRollout(true, [moderators])])]);
    server.served.etag = '"v2"';
    engineCalls.mockClear();
    await (flipt.getClientSync() as unknown as { refresh(): Promise<boolean> }).refresh();

    expect(flipt.isEnabledSync('everyone-on', '1', userContext(1))).toBe(false);
    expect(flipt.isEnabledSync('everyone-on', '2', userContext(2))).toBe(false);
    expect(flipt.isEnabledSync('everyone-on', '3', userContext(3, { isModerator: 'true' }))).toBe(
      true
    );
    expect(flipt.isEnabledSync('everyone-on', '7', userContext(7))).toBe(true);
    // POSITIVE CONTROL: the refresh reached the engine (it answered from the new state).
    expect(engineCalls).toHaveBeenCalled();
  });

  it('on: after a new snapshot that only flips a flag, the old cached answer is not served', async () => {
    const server = await fliptServer(state());
    const { flipt } = await client(server.url, { projectEvalCacheKeys: on });
    expect(flipt.isEnabledSync('everyone-on', '1', userContext(1))).toBe(true);

    // Same shape (no rollouts), so the same inputs: only the snapshot it was computed from differs.
    server.served.body = state([flag('everyone-on', false)]);
    server.served.etag = '"v2"';
    await (flipt.getClientSync() as unknown as { refresh(): Promise<boolean> }).refresh();

    expect(flipt.isEnabledSync('everyone-on', '1', userContext(1))).toBe(false);
    expect(flipt.isEnabledSync('everyone-on', '2', userContext(2))).toBe(false);
  });

  it('on: a body the engine rejects leaves the keys of the state it still holds', async () => {
    const server = await fliptServer(state());
    const { flipt, engineCalls } = await client(server.url, { projectEvalCacheKeys: on });
    expect(flipt.isEnabledSync('everyone-on', '1', userContext(1))).toBe(true);

    server.served.body = { namespace: { key: 'default' }, flags: 'not a list' };
    server.served.etag = '"bad"';
    engineCalls.mockClear();
    await (flipt.getClientSync() as unknown as { refresh(): Promise<boolean> }).refresh();

    expect(flipt.isEnabledSync('everyone-on', '2', userContext(2))).toBe(true);
    expect(engineCalls).toHaveBeenCalledTimes(0);
  });

  it('on: a client whose engine object was replaced is keyed as before', async () => {
    const { url } = await fliptServer(state());
    const { flipt, engineCalls } = await client(url, { projectEvalCacheKeys: on });
    const sdk = flipt.getClientSync() as unknown as { engine: object };
    // A different engine object, answering as the old one (delegation through the prototype), but
    // one the snapshot hook was never installed on.
    sdk.engine = Object.create(sdk.engine);

    for (let id = 1; id <= 5; id++) {
      expect(flipt.isEnabledSync('everyone-on', String(id), userContext(id))).toBe(true);
    }
    expect(engineCalls).toHaveBeenCalledTimes(5);
  });

  it('on: a gate that evaluates its own flag through the same client does not recurse', async () => {
    const { url } = await fliptServer(state());
    let flipt: ReturnType<typeof createFliptClient> | undefined;
    const gate = vi.fn(() => flipt?.isEnabledSync('projection-gate') === true);
    const built = await client(url, { projectEvalCacheKeys: gate });
    flipt = built.flipt;

    for (let id = 1; id <= 5; id++) flipt.isEnabledSync('everyone-on', String(id), userContext(id));
    // The gate's own flag (1 engine call, then cached) plus one for the projected flag.
    expect(built.engineCalls).toHaveBeenCalledTimes(2);
    expect(gate).toHaveBeenCalled();
  });
});
