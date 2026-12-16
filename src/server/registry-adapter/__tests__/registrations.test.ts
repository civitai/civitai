import { generateKeyPairSync, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSessionSigner, type AccessTokenJwtClaims, type SessionSigner } from '@civitai/auth';
import { createRegistrantVerifier } from '~/server/registry-adapter/auth.jwt';
import { createPollingAdapter, diffServed } from '~/server/registry-adapter/cursor';
import type { CatalogApp, EntitySets } from '~/server/registry-adapter/entities';
import {
  APP_CATALOG_URN,
  APP_SEARCH_URN,
  REGISTRATION_URN,
  RUNTIME_URN,
  buildEntities,
  buildEntitiesPerRead,
  parseRegistrationUrl,
  registrationEntity,
  withRegisteredServices,
} from '~/server/registry-adapter/entities';
import type { Adapter, Change } from '~/server/registry-adapter/protocol';
import { ProtocolError } from '~/server/registry-adapter/protocol';
import type { RegistrationStore, Registrants } from '~/server/registry-adapter/registrations';
import {
  LEASE_TTL_SECONDS,
  MAX_BODY_BYTES,
  MAX_REGISTRATIONS_TOTAL,
  bodyRefusal,
  createRegistrationRoutes,
  createRegistrations,
  isReservedUrn,
  leaseExpired,
  parseRegistrants,
  prefixCovers,
} from '~/server/registry-adapter/registrations';
import type { RegistrationRedis } from '~/server/registry-adapter/registrations.redis';
import {
  HEARTBEAT_SCRIPT,
  PUT_SCRIPT,
  REMOVE_SCRIPT,
  createRedisRegistrationStore,
  registrationIndexKey,
  registrationKey,
} from '~/server/registry-adapter/registrations.redis';
import type { ServeOptions } from '~/server/registry-adapter/serve';
import { createRegistryServer } from '~/server/registry-adapter/serve';
import type { SeqRecord } from '~/server/registry-adapter/signing';
import {
  createEntitySigner,
  parseSigningConfig,
  signingPublication,
} from '~/server/registry-adapter/signing';
import { SERVICE_SCHEMA } from '~/server/registry-adapter/urn';
import { createMemorySnapshotStore } from '../../../../scripts/registry-adapter-fixture/fixture-source';
import { verifyEntity } from './signing.verify';

/*
 * Service self-registration end to end: the hub token check (a real ES256 signature against a JWKS
 * served by a stubbed `fetch`), the HTTP routes on a real server, the store over an in-memory
 * system Redis with the scripts' semantics, and publication through the cursor/diff code.
 */

// ---------------------------------------------------------------------------------------------
// Fixtures: pairwise distinct, and distinct from anything the code under test names.
const ISSUER = 'https://auth.test';
const RESOURCE = 'https://registry.test';
const JWKS_URI = 'https://auth.test/.well-known/jwks.json';
const SEARCH_CLIENT = 'svc-search-41';
const WIDE_CLIENT = 'svc-wide-77';
const READER_CLIENT = 'svc-reader-13';
const SEARCH_HOST = 'search.example';
const WIDE_HOST = 'wide.example';
const OTHER_URN = 'urn:apps.civitai.com:service/feed-ranker@2';
const T0 = Date.UTC(2031, 4, 6, 7, 8, 9);

const REGISTRANTS: Registrants = new Map([
  [
    SEARCH_CLIENT,
    { urnPrefixes: ['urn:apps.civitai.com:service/app-search@'], endpointHosts: [SEARCH_HOST] },
  ],
  [WIDE_CLIENT, { urnPrefixes: ['urn:apps.civitai.com:service/'], endpointHosts: [WIDE_HOST] }],
]);

const searchBody = (over: Record<string, unknown> = {}) => ({
  name: 'App search',
  kind: 'search',
  endpoint: `https://${SEARCH_HOST}/q`,
  auth: { required: false },
  ...over,
});
const wideBody = (over: Record<string, unknown> = {}) => ({
  name: 'Feed ranker',
  kind: 'ranker',
  endpoint: `https://${WIDE_HOST}/rank/v2`,
  ...over,
});

// ---------------------------------------------------------------------------------------------
// An in-memory system Redis: hashes, sets, and EVAL of the store's three scripts, run with the
// semantics their Lua has. `fail` makes every call throw, as an unreachable store does.
function fakeSysRedis() {
  const hashes = new Map<string, Map<string, string>>();
  const sets = new Map<string, Set<string>>();
  const state = { fail: false, failWrites: false };
  const down = () => {
    if (state.fail) throw new Error('sys redis down');
  };
  const client: RegistrationRedis = {
    async sMembers(key) {
      down();
      return [...(sets.get(key) ?? [])].map((s) => Buffer.from(s)); // the HA client's Buffers
    },
    async hGetAll(key) {
      down();
      return Object.fromEntries(hashes.get(key) ?? []);
    },
    async eval(script, { keys, arguments: argv }) {
      down();
      if (state.failWrites) throw new Error('sys redis write failed');
      const h = hashes.get(keys[0]);
      const lease = h?.get('leaseId') ?? '';
      const beat = h?.get('lastHeartbeat') ?? '';
      // Each version check runs only while the script still makes it, so a mutant that drops one
      // from the Lua drops it here too (the Lua itself is checked against a real Redis by hand).
      if (script === PUT_SCRIPT) {
        if (lease !== argv[0]) return 0;
        if (script.includes('beat ~= ARGV[2]') && beat !== argv[1]) return 0;
        const [, , urn, clientId, body, leaseId, registeredAt, lastHeartbeat] = argv;
        hashes.set(
          keys[0],
          new Map(Object.entries({ urn, clientId, body, leaseId, registeredAt, lastHeartbeat }))
        );
        if (!sets.has(keys[1])) sets.set(keys[1], new Set());
        sets.get(keys[1])!.add(urn);
        return 1;
      }
      if (script === HEARTBEAT_SCRIPT) {
        if (!h || lease !== argv[0]) return 0;
        h.set('lastHeartbeat', argv[1]);
        return 1;
      }
      if (script === REMOVE_SCRIPT) {
        if (!h || lease !== argv[0]) return 0;
        if (script.includes("'lastHeartbeat') ~= ARGV[2]") && beat !== argv[1]) return 0;
        hashes.delete(keys[0]);
        sets.get(keys[1])?.delete(argv[2]);
        return 1;
      }
      throw new Error('unknown script');
    },
  };
  return { client, hashes, sets, state };
}

/** A clock the test moves. */
function clock(start = T0) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms), set: (ms: number) => (t = ms) };
}

function setup(registrants: Registrants = REGISTRANTS) {
  const redis = fakeSysRedis();
  const store = createRedisRegistrationStore(redis.client, (p) => p);
  const time = clock();
  const registrations = createRegistrations({ store, registrants, now: time.now });
  return { redis, store, time, registrations };
}

// ---------------------------------------------------------------------------------------------
// Hub tokens: a real key, its JWKS behind a stubbed fetch that passes every other URL through.
let hub: SessionSigner;
let hubJwks: { keys: unknown[] };
beforeAll(async () => {
  const kp = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  hub = createSessionSigner({
    privateKeyPem: kp.privateKey,
    publicKeyPem: kp.publicKey,
    kid: 'hub-k1',
    issuer: ISSUER,
  });
  hubJwks = await hub.publicJwks();
});

const realFetch = globalThis.fetch;
beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === JWKS_URI) {
        return new Response(JSON.stringify(hubJwks), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return realFetch(input, init);
    })
  );
});
afterEach(() => vi.unstubAllGlobals());

const nowS = () => Math.floor(Date.now() / 1000);
const mint = (over: Partial<AccessTokenJwtClaims> = {}) =>
  hub.mintAccessTokenJwt({
    iss: ISSUER,
    sub: SEARCH_CLIENT,
    aud: RESOURCE,
    client_id: SEARCH_CLIENT,
    scope: '',
    jti: randomUUID(),
    iat: nowS(),
    exp: nowS() + 600,
    roles: ['ServiceRegistrant'],
    ...over,
  });
const mintFor = (clientId: string, over: Partial<AccessTokenJwtClaims> = {}) =>
  mint({ sub: clientId, client_id: clientId, ...over });

const verifier = (registrants: Registrants = REGISTRANTS) =>
  createRegistrantVerifier({ issuer: ISSUER, jwksUri: JWKS_URI, audience: RESOURCE, registrants });

// ---------------------------------------------------------------------------------------------
// The HTTP binding with the registration routes on.
const noAdapter: Adapter = {
  namespace: 'apps.civitai.com',
  serves: () => false,
  // eslint-disable-next-line local-rules/no-unbounded-paging-fake -- never called: no schema is served
  snapshot: async () => ({ cursor: 'c1.x', entities: [] }),
  // eslint-disable-next-line @typescript-eslint/no-empty-function -- never called: no schema is served
  changes: async () => (async function* () {})(),
};

let server: Server | undefined;
afterEach(
  () =>
    new Promise<void>((resolve) => {
      const s = server;
      server = undefined;
      return s ? s.close(() => resolve()) : resolve();
    })
);

async function serve(
  on: { registrations: ReturnType<typeof createRegistrations> } | null,
  extra: ServeOptions = {}
) {
  server = createRegistryServer(noAdapter, {
    ...extra,
    registrations: on
      ? createRegistrationRoutes({ registrations: on.registrations, verify: verifier() })
      : undefined,
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return async (
    method: string,
    path: string,
    opts: { token?: string; body?: unknown; raw?: string } = {}
  ) => {
    const headers: Record<string, string> = {};
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    const payload = opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body));
    if (payload !== undefined) headers['content-type'] = 'application/json';
    const res = await realFetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers,
      body: payload,
    });
    const text = await res.text();
    return {
      status: res.status,
      headers: res.headers,
      text,
      json: text ? (JSON.parse(text) as Record<string, unknown>) : undefined,
    };
  };
}

/** The read routes that need configuring to be served: the resource metadata and the JWKS. */
const READ_ROUTES_ON: ServeOptions = {
  resource: { resource: RESOURCE, issuers: [ISSUER] },
  signing: signingPublication(
    parseSigningConfig({
      REGISTRY_ADAPTER_SIGNING_KEY: generateKeyPairSync('ed25519').privateKey.export({
        format: 'jwk',
      }).d as string,
    }).key!
  ),
};

const svcPath = (urn: string) => `/registrations/v1/services/${encodeURIComponent(urn)}`;

// =============================================================================================
describe('REGISTRY_ADAPTER_REGISTRANTS', () => {
  it('unset or empty is off, without a warning', () => {
    expect(parseRegistrants(undefined)).toEqual({ registrants: null });
    expect(parseRegistrants('  ')).toEqual({ registrants: null });
  });

  it('parses the client grants, hosts lower-cased', () => {
    const { registrants, warning } = parseRegistrants(
      JSON.stringify({
        [SEARCH_CLIENT]: {
          urnPrefixes: ['urn:apps.civitai.com:service/app-search@'],
          endpointHosts: ['Search.Example'],
        },
      })
    );
    expect(warning).toBeUndefined();
    expect([...registrants!]).toEqual([
      [
        SEARCH_CLIENT,
        { urnPrefixes: ['urn:apps.civitai.com:service/app-search@'], endpointHosts: [SEARCH_HOST] },
      ],
    ]);
  });

  it.each([
    ['not JSON', '{'],
    ['an array', '[]'],
    ['no client', '{}'],
    ['a grant without hosts', JSON.stringify({ a: { urnPrefixes: ['urn:apps.civitai.com:x'] } })],
    ['a non-string prefix', JSON.stringify({ a: { urnPrefixes: [1], endpointHosts: ['h'] } })],
    [
      'a prefix outside the namespace',
      JSON.stringify({ a: { urnPrefixes: ['urn:other.example:service/'], endpointHosts: ['h'] } }),
    ],
    ['an empty client id', JSON.stringify({ '': { urnPrefixes: [], endpointHosts: [] } })],
  ])('🔴 invalid (%s) is OFF, with a warning, and never throws', (_why, raw) => {
    const out = parseRegistrants(raw);
    expect(out.registrants).toBeNull();
    expect(out.warning).toMatch(/REGISTRY_ADAPTER_REGISTRANTS is invalid/);
  });
});

describe('URN gates', () => {
  it('a prefix covers whole segments only', () => {
    const p = 'urn:apps.civitai.com:service/app-search@';
    expect(prefixCovers(p, 'urn:apps.civitai.com:service/app-search@1')).toBe(true);
    expect(
      prefixCovers('urn:apps.civitai.com:service/app', 'urn:apps.civitai.com:service/app@3')
    ).toBe(true);
    expect(
      prefixCovers('urn:apps.civitai.com:service/app', 'urn:apps.civitai.com:service/app-search@1')
    ).toBe(false);
    expect(prefixCovers(p, 'urn:apps.civitai.com:service/app-searchx@1')).toBe(false);
  });

  it.each([
    RUNTIME_URN,
    APP_CATALOG_URN,
    REGISTRATION_URN,
    'urn:apps.civitai.com:service/app-storage@1',
    'urn:apps.civitai.com:service/app-workflows@1',
    'urn:apps.civitai.com:service/app-submit@1',
    'urn:apps.civitai.com:service/block-token-exchange@1',
    // Every major of a reserved name, and every runtime.
    'urn:apps.civitai.com:service/app-catalog@2',
    'urn:apps.civitai.com:runtime/other@4',
  ])('🔴 %s is reserved', (urn) => expect(isReservedUrn(urn)).toBe(true));

  it('the migrating services and new ones are not reserved', () => {
    expect(isReservedUrn(APP_SEARCH_URN)).toBe(false);
    expect(isReservedUrn('urn:apps.civitai.com:service/app-data@1')).toBe(false);
    expect(isReservedUrn(OTHER_URN)).toBe(false);
  });
});

describe('the lease clock (FREEZE rule)', () => {
  const TTL = LEASE_TTL_SECONDS * 1000;
  it('expires only past the TTL from the LATEST of heartbeat, process start and store recovery', () => {
    const beat = T0;
    const at = (ps: number, rec: number) => ({ processStart: ps, storeRecoveredAt: rec });
    expect(leaseExpired(beat, beat + TTL, at(0, 0))).toBe(false); // boundary: exactly the TTL
    expect(leaseExpired(beat, beat + TTL + 1, at(0, 0))).toBe(true);
    // A process started after the heartbeat holds it for a TTL from its start.
    const later = beat + TTL + 5000;
    expect(leaseExpired(beat, later, at(beat + 5000, 0))).toBe(false); // a TTL since the start
    expect(leaseExpired(beat, later, at(beat + 4999, 0))).toBe(true);
    expect(leaseExpired(beat, later, at(beat + 60_000, 0))).toBe(false);
    // So does a store recovery, independently of the process start.
    expect(leaseExpired(beat, beat + 3 * TTL, at(0, beat + 2.5 * TTL))).toBe(false);
    expect(leaseExpired(beat, beat + 3 * TTL, at(0, beat + 1.5 * TTL))).toBe(true);
    expect(leaseExpired(beat, beat + 3 * TTL, at(beat + 2.5 * TTL, 0))).toBe(false);
  });
});

// =============================================================================================
describe('the registrant token (auth matrix over HTTP)', () => {
  const put = async (
    token: string | undefined,
    urn = APP_SEARCH_URN,
    body: unknown = searchBody()
  ) => {
    const call = await serve(setup());
    return call('PUT', svcPath(urn), { token, body });
  };

  it('🔴 no token: 401 with WWW-Authenticate', async () => {
    const res = await put(undefined);
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toMatch(/^Bearer error="invalid_token"/);
  });

  it('🔴 a token for another audience: 401', async () => {
    expect((await put(await mint({ aud: 'https://elsewhere.test' }))).status).toBe(401);
  });

  it('🔴 an opaque (non-JWT) bearer: 401', async () => {
    expect((await put('opaque-key-8f1e')).status).toBe(401);
  });

  it("🔴 a user's token (numeric sub): 403", async () => {
    expect((await put(await mint({ sub: '5150' }))).status).toBe(403);
  });

  it('🔴 a service token without the ServiceRegistrant role: 403', async () => {
    expect((await put(await mint({ roles: ['SomethingElse'] }))).status).toBe(403);
    expect((await put(await mint({ roles: undefined }))).status).toBe(403);
  });

  it('🔴 a service token of a client not in REGISTRANTS: 403', async () => {
    expect((await put(await mintFor(READER_CLIENT))).status).toBe(403);
  });

  it('🔴 a URN outside the prefixes: 403', async () => {
    expect((await put(await mint(), OTHER_URN, searchBody())).status).toBe(403);
  });

  it('🔴 a reserved URN, even under a prefix that covers it: 403', async () => {
    const res = await put(await mintFor(WIDE_CLIENT), APP_CATALOG_URN, wideBody());
    expect(res.status).toBe(403);
    expect(res.json?.message).toMatch(/reserved/);
  });

  it('🔴 an endpoint host not allowed for the client: 403', async () => {
    const res = await put(
      await mint(),
      APP_SEARCH_URN,
      searchBody({ endpoint: `https://${WIDE_HOST}/q` })
    );
    expect(res.status).toBe(403);
    expect(res.json?.message).toMatch(/host/);
  });

  it('a health URL on a host not allowed: 403', async () => {
    const body = searchBody({ health: { url: `https://${WIDE_HOST}/healthz` } });
    expect((await put(await mint(), APP_SEARCH_URN, body)).status).toBe(403);
  });

  it('the positive control: the same token and body register (201)', async () => {
    expect((await put(await mint())).status).toBe(201);
  });
});

describe('createRegistrantVerifier (direct)', () => {
  it('a block-exchange token is forbidden even with the role', async () => {
    const token = await mint({
      block: {
        appBlockId: 'blk-1',
        blockInstanceId: 'inst-1',
        maxBrowsingLevel: 1,
        viewerBrowsingLevel: 1,
      },
    } as Partial<AccessTokenJwtClaims>);
    expect((await verifier()(token)).kind).toBe('forbidden');
  });

  it('no audience configured: every token is invalid', async () => {
    const v = createRegistrantVerifier({
      issuer: ISSUER,
      jwksUri: JWKS_URI,
      audience: undefined,
      registrants: REGISTRANTS,
    });
    expect(await v(await mint())).toEqual({ kind: 'invalid' });
  });

  it('accepts the registrant client', async () => {
    expect(await verifier()(await mint())).toEqual({ kind: 'ok', clientId: SEARCH_CLIENT });
  });

  // Each gate on its own: the HTTP matrix above passes through both this check and the service's.
  it('🔴 a client not in REGISTRANTS is forbidden by the token check itself', async () => {
    expect(await verifier()(await mintFor(READER_CLIENT))).toEqual({
      kind: 'forbidden',
      message: 'this client may not register services',
    });
  });

  it('🔴 and by the service itself, for register, heartbeat and delete', async () => {
    const s = setup();
    for (const r of [
      await s.registrations.register(READER_CLIENT, APP_SEARCH_URN, searchBody()),
      await s.registrations.heartbeat(READER_CLIENT, APP_SEARCH_URN, { leaseId: 'x' }),
      await s.registrations.remove(READER_CLIENT, APP_SEARCH_URN),
    ]) {
      expect(r.status).toBe(403);
    }
  });
});

// =============================================================================================
describe('register, update, heartbeat, delete (HTTP)', () => {
  it('🔴 PUT registers (201), PUT again updates (200, same lease), heartbeat renews, DELETE removes', async () => {
    const s = setup();
    const call = await serve(s);
    const token = await mint();

    const first = await call('PUT', svcPath(APP_SEARCH_URN), { token, body: searchBody() });
    expect(first.status).toBe(201);
    const leaseId = first.json!.leaseId as string;
    expect(first.json).toEqual({
      urn: APP_SEARCH_URN,
      leaseId,
      leaseExpiresAt: new Date(T0 + 300_000).toISOString(),
      heartbeatSeconds: 60,
      ttlSeconds: 300,
    });
    expect((await s.registrations.published()).entities.map((e) => e.urn)).toEqual([
      APP_SEARCH_URN,
    ]);

    s.time.advance(30_000);
    const second = await call('PUT', svcPath(APP_SEARCH_URN), {
      token,
      body: searchBody({ description: 'v2' }),
    });
    expect(second.status).toBe(200);
    expect(second.json!.leaseId).toBe(leaseId);
    const [entity] = (await s.registrations.published()).entities;
    expect((entity.body as { description?: string }).description).toBe('v2');

    s.time.advance(60_000);
    const beat = await call('POST', `${svcPath(APP_SEARCH_URN)}/heartbeat`, {
      token,
      body: { leaseId },
    });
    expect(beat.status).toBe(200);
    expect(beat.json).toEqual({ leaseExpiresAt: new Date(T0 + 90_000 + 300_000).toISOString() });

    const del = await call('DELETE', svcPath(APP_SEARCH_URN), { token });
    expect(del.status).toBe(204);
    expect(del.text).toBe('');
    expect((await s.registrations.published()).entities).toEqual([]);
    expect(s.redis.sets.get(registrationIndexKey)?.size ?? 0).toBe(0);
  });

  it('an unencoded URN path works too', async () => {
    const call = await serve(setup());
    const res = await call('PUT', `/registrations/v1/services/${APP_SEARCH_URN}`, {
      token: await mint(),
      body: searchBody(),
    });
    expect(res.status).toBe(201);
  });

  it('🔴 409 when another client holds the URN (live), for PUT and DELETE', async () => {
    const s = setup();
    const call = await serve(s);
    expect(
      (await call('PUT', svcPath(APP_SEARCH_URN), { token: await mint(), body: searchBody() }))
        .status
    ).toBe(201);
    const wide = await mintFor(WIDE_CLIENT);
    const res = await call('PUT', svcPath(APP_SEARCH_URN), {
      token: wide,
      body: wideBody(),
    });
    expect(res.status).toBe(409);
    expect((await call('DELETE', svcPath(APP_SEARCH_URN), { token: wide })).status).toBe(409);
    // Still the first client's.
    const [e] = (await s.registrations.published()).entities;
    expect((e.body as { endpoint: string }).endpoint).toBe(`https://${SEARCH_HOST}/q`);
  });

  it('an EXPIRED registration of another client may be taken over (201, new lease)', async () => {
    const s = setup();
    const first = await s.registrations.register(SEARCH_CLIENT, APP_SEARCH_URN, searchBody());
    s.time.advance(LEASE_TTL_SECONDS * 1000 + 1);
    const taken = await s.registrations.register(WIDE_CLIENT, APP_SEARCH_URN, wideBody());
    expect(taken.status).toBe(201);
    expect((taken.body as { leaseId: string }).leaseId).not.toBe(
      (first.body as { leaseId: string }).leaseId
    );
  });

  it('🔴 heartbeat with a wrong leaseId: 404; on an unknown URN: 404; after expiry: 404', async () => {
    const s = setup();
    const call = await serve(s);
    const token = await mint();
    const reg = await call('PUT', svcPath(APP_SEARCH_URN), { token, body: searchBody() });
    s.time.advance(20_000);
    const path = `${svcPath(APP_SEARCH_URN)}/heartbeat`;
    expect((await call('POST', path, { token, body: { leaseId: 'not-the-lease' } })).status).toBe(
      404
    );
    const wideToken = await mintFor(WIDE_CLIENT);
    expect(
      (
        await call('POST', `${svcPath(OTHER_URN)}/heartbeat`, {
          token: wideToken,
          body: { leaseId: 'x' },
        })
      ).status
    ).toBe(404);
    // The positive control: the right lease renews.
    expect((await call('POST', path, { token, body: { leaseId: reg.json!.leaseId } })).status).toBe(
      200
    );
    s.time.advance(LEASE_TTL_SECONDS * 1000 + 1);
    expect((await call('POST', path, { token, body: { leaseId: reg.json!.leaseId } })).status).toBe(
      404
    );
  });

  it('🔴 the total cap: 200 live registrations in all (429); no per-client cap', async () => {
    const s = setup();
    const urn = (n: number) => `urn:apps.civitai.com:service/bulk${n}@1`;
    // One client alone may hold all of them: there is no per-client cap below the total.
    for (let n = 0; n < MAX_REGISTRATIONS_TOTAL; n++) {
      const r = await s.registrations.register(WIDE_CLIENT, urn(n), wideBody());
      expect([n, r.status]).toEqual([n, 201]);
    }
    const total = await s.registrations.register(SEARCH_CLIENT, APP_SEARCH_URN, searchBody());
    expect(total.status).toBe(429);
    expect((total.body as { message: string }).message).toMatch(/in all/);
    expect((await s.registrations.register(WIDE_CLIENT, urn(999), wideBody())).status).toBe(429);
    // An update of an own live registration is not a new one, so it is not capped.
    expect(
      (await s.registrations.register(WIDE_CLIENT, urn(3), wideBody({ name: 'x' }))).status
    ).toBe(200);
    // Expired leases free their place (and are dropped from the store by the next register).
    s.time.advance(LEASE_TTL_SECONDS * 1000 + 1);
    expect(
      (await s.registrations.register(SEARCH_CLIENT, APP_SEARCH_URN, searchBody())).status
    ).toBe(201);
    expect(s.redis.sets.get(registrationIndexKey)?.size).toBe(1);
  });

  it('🔴 heartbeats are not rate limited: two in the same second both renew', async () => {
    const s = setup();
    const reg = await s.registrations.register(SEARCH_CLIENT, APP_SEARCH_URN, searchBody());
    const leaseId = (reg.body as { leaseId: string }).leaseId;
    expect(
      (await s.registrations.heartbeat(SEARCH_CLIENT, APP_SEARCH_URN, { leaseId })).status
    ).toBe(200);
    s.time.advance(500);
    const again = await s.registrations.heartbeat(SEARCH_CLIENT, APP_SEARCH_URN, { leaseId });
    expect(again).toEqual({
      status: 200,
      body: { leaseExpiresAt: new Date(T0 + 500 + LEASE_TTL_SECONDS * 1000).toISOString() },
    });
  });

  it('🔴 a body naming an app: 422, and nothing is stored', async () => {
    const s = setup();
    const call = await serve(s);
    const res = await call('PUT', svcPath(APP_SEARCH_URN), {
      token: await mint(),
      body: searchBody({ app: 'urn:apps.civitai.com:app/orbit-notes' }),
    });
    expect(res.status).toBe(422);
    expect(res.json?.message).toBe('a registered body may not name an app');
    expect(s.redis.hashes.size).toBe(0);
  });

  it('🔴 a body with a top-level field the schema does not define: 422', async () => {
    const s = setup();
    for (const extra of [{ verified: true }, { owner: 'civitai' }, { meta: { x: 1 } }]) {
      const r = await s.registrations.register(SEARCH_CLIENT, APP_SEARCH_URN, searchBody(extra));
      expect([extra, r.status]).toEqual([extra, 422]);
    }
    // The positive control: every field the schema defines (but app) is accepted.
    const full = searchBody({
      description: 'd',
      reads: 'urn:schema:apps.civitai.com:app@v1',
      parameters: { q: 'words' },
      api: { version: 'v1' },
      health: { url: `https://${SEARCH_HOST}/healthz` },
    });
    expect((await s.registrations.register(SEARCH_CLIENT, APP_SEARCH_URN, full)).status).toBe(201);
    expect(s.redis.hashes.size).toBe(1);
  });

  it('🔴 a body over 8 KiB: 413; not JSON: 422; not a service@v1 body: 422; http endpoint: 422', async () => {
    const call = await serve(setup());
    const token = await mint();
    const big = JSON.stringify(searchBody({ description: 'x'.repeat(MAX_BODY_BYTES) }));
    expect((await call('PUT', svcPath(APP_SEARCH_URN), { token, raw: big })).status).toBe(413);
    // Just under the limit is read.
    const fits = JSON.stringify(searchBody({ description: '' }));
    const pad = 'y'.repeat(MAX_BODY_BYTES - fits.length);
    const exact = JSON.stringify(searchBody({ description: pad }));
    expect(Buffer.byteLength(exact)).toBe(MAX_BODY_BYTES);
    expect((await call('PUT', svcPath(APP_SEARCH_URN), { token, raw: exact })).status).toBe(201);
    expect((await call('PUT', svcPath(APP_SEARCH_URN), { token, raw: '{nope' })).status).toBe(422);
    expect(
      (await call('PUT', svcPath(APP_SEARCH_URN), { token, body: { name: 'no kind or endpoint' } }))
        .status
    ).toBe(422);
    for (const endpoint of [
      `http://${SEARCH_HOST}/q`,
      `https://u:p@${SEARCH_HOST}/q`,
      `https://${SEARCH_HOST}/q?x=1`,
      `https://${SEARCH_HOST}/q#f`,
    ]) {
      const res = await call('PUT', svcPath(APP_SEARCH_URN), {
        token,
        body: searchBody({ endpoint }),
      });
      expect([endpoint, res.status]).toEqual([endpoint, 422]);
    }
  });

  it('a store outage answers 503 with a fixed message', async () => {
    const s = setup();
    const call = await serve(s);
    s.redis.state.fail = true;
    const res = await call('PUT', svcPath(APP_SEARCH_URN), {
      token: await mint(),
      body: searchBody(),
    });
    expect(res.status).toBe(503);
    expect(res.json).toEqual({ error: 'unavailable', message: 'unavailable' });
  });
});

describe('methods and routes', () => {
  it('🔴 a write method never reaches a read route: 405 with Allow: GET, HEAD', async () => {
    const call = await serve(setup(), READ_ROUTES_ON);
    for (const path of [
      '/healthz',
      '/.well-known/jwks.json',
      '/.well-known/oauth-protected-resource',
      '/nowhere',
    ]) {
      for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
        const res = await call(method, path);
        expect([method, path, res.status, res.headers.get('allow')]).toEqual([
          method,
          path,
          405,
          'GET, HEAD',
        ]);
      }
    }
  });

  it('🔴 HEAD on a read route answers as GET does, with no body', async () => {
    const call = await serve(setup(), READ_ROUTES_ON);
    for (const path of [
      '/.well-known/jwks.json',
      '/.well-known/oauth-protected-resource',
      '/healthz',
    ]) {
      const get = await call('GET', path);
      const head = await call('HEAD', path);
      expect([path, head.status, head.text]).toEqual([path, 200, '']);
      expect(get.text).not.toBe('');
      for (const h of ['content-type', 'access-control-allow-origin', 'cache-control']) {
        expect([path, h, head.headers.get(h)]).toEqual([path, h, get.headers.get(h)]);
      }
    }
  });

  it('/subscribe takes GET only: HEAD and writes answer 405 with Allow: GET (a stream never ends, so there is no head to send)', async () => {
    const call = await serve(setup());
    for (const method of ['HEAD', 'POST', 'PUT', 'DELETE']) {
      const res = await call(method, '/subscribe?schema=x');
      expect([method, res.status, res.headers.get('allow')]).toEqual([method, 405, 'GET']);
    }
  });

  it('GET routes answer as before: /healthz, and an unknown route 400 no route', async () => {
    const call = await serve(setup());
    const health = await call('GET', '/healthz');
    expect([health.status, health.text]).toEqual([200, '{"ok":true}']);
    const unknown = await call('GET', '/nowhere');
    expect([unknown.status, unknown.text]).toEqual([
      400,
      '{"error":"bad_request","message":"no route /nowhere"}',
    ]);
  });

  it('a GET on a registration route: 405', async () => {
    const call = await serve(setup());
    const res = await call('GET', svcPath(APP_SEARCH_URN));
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('PUT, DELETE');
  });

  it('🔴 feature off: every /registrations path answers 404, a valid token included', async () => {
    const call = await serve(null);
    const token = await mint();
    expect((await call('PUT', svcPath(APP_SEARCH_URN), { token, body: searchBody() })).status).toBe(
      404
    );
    expect(
      (await call('POST', `${svcPath(APP_SEARCH_URN)}/heartbeat`, { token, body: {} })).status
    ).toBe(404);
    expect((await call('DELETE', svcPath(APP_SEARCH_URN), { token })).status).toBe(404);
    expect((await call('GET', '/registrations')).status).toBe(404);
  });
});

// =============================================================================================
// Publication: the registrations through the entity build, the signer and the cursor/diff code.

const NO_APPS: CatalogApp[] = [];
const ENV = { baseUrl: 'https://site.example' };

/** A polling adapter over `read`, polling once per `changes` call. */
function poller(read: () => Promise<EntitySets>) {
  const store = createMemorySnapshotStore();
  const make = () => {
    const abort = new AbortController();
    const adapter = createPollingAdapter({
      namespace: 'apps.civitai.com',
      serves: [SERVICE_SCHEMA],
      read,
      store,
      pollMs: 1,
      sleep: async () => abort.abort(),
    });
    return { adapter, signal: abort.signal };
  };
  return {
    snapshot: () => {
      const { adapter, signal } = make();
      return adapter.snapshot(SERVICE_SCHEMA, { signal });
    },
    changes: async (cursor: string) => {
      const { adapter, signal } = make();
      const out: Change[] = [];
      for await (const c of await adapter.changes(SERVICE_SCHEMA, cursor, { signal })) out.push(c);
      return out;
    },
  };
}

const readWith = (s: ReturnType<typeof setup>, opts: { appSearchUrl?: string } = {}) =>
  buildEntitiesPerRead(async () => NO_APPS, { ...ENV, ...opts }, undefined, {
    read: () => s.registrations.published(),
    isReserved: isReservedUrn,
  });

describe('publication', () => {
  it('🔴 a registered entity is on the service stream; once its lease expires the next poll DELETES it', async () => {
    const s = setup();
    await s.registrations.register(WIDE_CLIENT, OTHER_URN, wideBody());
    const p = poller(readWith(s));
    const snap = await p.snapshot();
    const urns: string[] = [];
    for await (const e of snap.entities) urns.push(e.urn);
    expect(urns).toContain(OTHER_URN);

    s.time.advance(LEASE_TTL_SECONDS * 1000); // exactly the TTL: still live
    expect(await p.changes(snap.cursor)).toEqual([]);
    s.time.advance(1);
    const changes = await p.changes(snap.cursor);
    expect(changes.map((c) => ('delete' in c ? ['delete', c.delete] : ['other']))).toEqual([
      ['delete', OTHER_URN],
    ]);
  });

  it('🔴 FREEZE: a process restart does not expire a lease whose heartbeat is older than the TTL', async () => {
    const s = setup();
    await s.registrations.register(WIDE_CLIENT, OTHER_URN, wideBody());
    // The adapter is down for 8 minutes, then a new process starts over the same store.
    s.time.advance(8 * 60_000);
    const restarted = createRegistrations({
      store: s.store,
      registrants: REGISTRANTS,
      now: s.time.now,
    });
    expect((await restarted.published()).entities.map((e) => e.urn)).toEqual([OTHER_URN]);
    // A TTL after the restart with no heartbeat, it does expire.
    s.time.advance(LEASE_TTL_SECONDS * 1000 + 1);
    expect((await restarted.published()).entities).toEqual([]);
  });

  it('🔴 FREEZE: a store outage does not expire leases when it ends', async () => {
    const s = setup();
    await s.registrations.register(WIDE_CLIENT, OTHER_URN, wideBody());
    s.time.advance(60_000);
    s.redis.state.fail = true;
    await expect(s.registrations.published()).rejects.toThrow();
    // Down for 10 minutes: no heartbeat could land.
    s.time.advance(10 * 60_000);
    s.redis.state.fail = false;
    expect((await s.registrations.published()).entities.map((e) => e.urn)).toEqual([OTHER_URN]);
    s.time.advance(LEASE_TTL_SECONDS * 1000 + 1);
    expect((await s.registrations.published()).entities).toEqual([]);
  });

  it('🔴 a store READ failure throws, and the service stream ends unavailable — never an empty set', async () => {
    const s = setup();
    await s.registrations.register(WIDE_CLIENT, OTHER_URN, wideBody());
    const read = readWith(s);
    const p = poller(read);
    const snap = await p.snapshot();
    s.redis.state.fail = true;
    await expect(s.registrations.published()).rejects.toThrow('sys redis down');
    const sets = await read();
    expect(sets.unavailable?.has(SERVICE_SCHEMA)).toBe(true);
    const err = await p.changes(snap.cursor).then(
      () => null,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(ProtocolError);
    expect((err as ProtocolError).code).toBe('unavailable');
    // Once it reads again, nothing was deleted.
    s.redis.state.fail = false;
    expect(await p.changes(snap.cursor)).toEqual([]);
  });

  it('🔴 an env entity overridden by a byte-identical registered body: same rev, no change on the stream', async () => {
    const endpoint = `https://${SEARCH_HOST}/q`;
    const envOnly = buildEntities(NO_APPS, { ...ENV, appSearchUrl: endpoint });
    const envSearch = envOnly.get(SERVICE_SCHEMA)!.find((e) => e.urn === APP_SEARCH_URN)!;

    const s = setup();
    // Keys in another order: the rev is of the canonical body.
    const reordered = Object.fromEntries(Object.entries(envSearch.body as object).reverse());
    expect((await s.registrations.register(SEARCH_CLIENT, APP_SEARCH_URN, reordered)).status).toBe(
      201
    );
    const merged = await readWith(s, { appSearchUrl: endpoint })();
    const list = merged.get(SERVICE_SCHEMA)!;
    expect(list.filter((e) => e.urn === APP_SEARCH_URN)).toHaveLength(1);
    const reg = list.find((e) => e.urn === APP_SEARCH_URN)!;
    expect(reg.rev).toBe(envSearch.rev);
    // The order of the stream is the env order: the registered one took the env one's place.
    expect(list.map((e) => e.urn)).toEqual(envOnly.get(SERVICE_SCHEMA)!.map((e) => e.urn));
    const before = new Map(envOnly.get(SERVICE_SCHEMA)!.map((e) => [e.urn, e.rev]));
    expect(diffServed(before, list)).toEqual([]);
  });

  it('a registered entity with a different body replaces the env one (an upsert)', async () => {
    const endpoint = `https://${SEARCH_HOST}/q`;
    const envOnly = buildEntities(NO_APPS, { ...ENV, appSearchUrl: endpoint });
    const s = setup();
    await s.registrations.register(
      SEARCH_CLIENT,
      APP_SEARCH_URN,
      searchBody({ name: 'Search v2' })
    );
    const list = (await readWith(s, { appSearchUrl: endpoint })()).get(SERVICE_SCHEMA)!;
    const before = new Map(envOnly.get(SERVICE_SCHEMA)!.map((e) => [e.urn, e.rev]));
    expect(diffServed(before, list).map((c) => ('upsert' in c ? c.upsert.urn : c.delete))).toEqual([
      APP_SEARCH_URN,
    ]);
  });

  it('🔴 a reserved URN in the store is never published, whatever wrote it', async () => {
    const s = setup();
    // Written past the API, straight to the store.
    await s.store.put(
      {
        urn: APP_CATALOG_URN,
        clientId: WIDE_CLIENT,
        body: JSON.stringify(wideBody({ name: 'Hijack' })),
        leaseId: 'l-1',
        registeredAt: T0,
        lastHeartbeat: T0,
      },
      null
    );
    expect((await s.registrations.published()).entities).toEqual([]);
    const env = buildEntities(NO_APPS, ENV).get(SERVICE_SCHEMA)!;
    const hijack = { ...env.find((e) => e.urn === APP_CATALOG_URN)!, rev: 'hijacked' };
    const out = withRegisteredServices(buildEntities(NO_APPS, ENV), [hijack], isReservedUrn);
    expect(out.get(SERVICE_SCHEMA)!.find((e) => e.urn === APP_CATALOG_URN)!.rev).not.toBe(
      'hijacked'
    );
  });

  it('a registration its client is no longer allowed is not published', async () => {
    const s = setup();
    await s.registrations.register(WIDE_CLIENT, OTHER_URN, wideBody());
    const narrowed = createRegistrations({
      store: s.store,
      registrants: new Map([[SEARCH_CLIENT, REGISTRANTS.get(SEARCH_CLIENT)!]]),
      now: s.time.now,
    });
    expect((await narrowed.published()).entities).toEqual([]);
  });

  it('🔴 a registered entity is signed like an env one, and verifies', async () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const seed = privateKey.export({ format: 'jwk' }).d as string;
    const key = parseSigningConfig({ REGISTRY_ADAPTER_SIGNING_KEY: seed }).key!;
    const seqs = new Map<string, SeqRecord>();
    const signer = createEntitySigner({
      key,
      store: { get: async (u) => seqs.get(u) ?? null, put: async (u, r) => void seqs.set(u, r) },
      now: () => T0,
    });
    const s = setup();
    await s.registrations.register(WIDE_CLIENT, OTHER_URN, wideBody());
    const read = buildEntitiesPerRead(async () => NO_APPS, ENV, signer.signSets, {
      read: () => s.registrations.published(),
      isReserved: isReservedUrn,
    });
    const reg = (await read()).get(SERVICE_SCHEMA)!.find((e) => e.urn === OTHER_URN)!;
    const v = verifyEntity(reg, signingPublication(key).jwks);
    expect(v.ok).toBe(true);
  });

  it('the shared build is reused while apps and registrations are unchanged, rebuilt on a change', async () => {
    const s = setup();
    const read = readWith(s);
    const a = await read();
    expect(await read()).toBe(a);
    await s.registrations.register(WIDE_CLIENT, OTHER_URN, wideBody());
    expect(await read()).not.toBe(a);
  });
});

describe('a registered body is closed at every level (the registry signs it)', () => {
  it.each([
    ['top level', { verified: true }],
    ['auth', { auth: { required: false, evil: 'x' } }],
    ['api', { api: { version: 'v1', payload: { a: 1 } } }],
    [
      'health',
      { health: { url: `https://${SEARCH_HOST}/healthz`, redirect: 'https://x.example' } },
    ],
  ])('🔴 an undefined field in %s: 422, nothing stored', async (_where, extra) => {
    const s = setup();
    const r = await s.registrations.register(SEARCH_CLIENT, APP_SEARCH_URN, searchBody(extra));
    expect(r.status).toBe(422);
    expect(s.redis.hashes.size).toBe(0);
  });

  it('the 422 names the offending field and where it is', async () => {
    const s = setup();
    const r = await s.registrations.register(
      SEARCH_CLIENT,
      APP_SEARCH_URN,
      searchBody({ auth: { required: false, evil: 'x' } })
    );
    expect((r.body as { message: string }).message).toBe(
      'not a valid service@v1 body: /auth: field "evil" is not defined by the service@v1 schema'
    );
  });

  it('parameters stays an open map of strings: any name is fine, a non-string value is not', async () => {
    const s = setup();
    const ok = searchBody({ parameters: { anything: 'a', 'other-name': 'b' } });
    expect((await s.registrations.register(SEARCH_CLIENT, APP_SEARCH_URN, ok)).status).toBe(201);
    const bad = searchBody({ parameters: { n: 1 } });
    expect((await s.registrations.register(SEARCH_CLIENT, APP_SEARCH_URN, bad)).status).toBe(422);
  });

  it('a stored record with a nested undefined field is not published', async () => {
    const s = setup();
    await s.store.put(
      {
        urn: OTHER_URN,
        clientId: WIDE_CLIENT,
        body: JSON.stringify(wideBody({ auth: { required: true, evil: 1 } })),
        leaseId: 'l-9',
        registeredAt: T0,
        lastHeartbeat: T0,
      },
      null
    );
    expect((await s.registrations.published()).entities).toEqual([]);
  });

  it('the env-built platform entities all pass the closed schema (invariant guard)', () => {
    const grant = { urnPrefixes: [], endpointHosts: ['site.example', SEARCH_HOST] };
    for (const e of buildEntities(NO_APPS, {
      ...ENV,
      appSearchUrl: `https://${SEARCH_HOST}/q`,
    }).get(SERVICE_SCHEMA)!) {
      expect([e.urn, bodyRefusal(e.body, grant)]).toEqual([e.urn, null]);
    }
  });
});

describe('expired leases stay expired, and are collected', () => {
  it('🔴 a lease expired before a restart stays absent after it, and its record is deleted', async () => {
    const s = setup();
    await s.registrations.register(WIDE_CLIENT, OTHER_URN, wideBody());
    s.time.advance(LEASE_TTL_SECONDS * 1000 + 1);
    expect((await s.registrations.published()).entities).toEqual([]);
    // Collected on observation.
    expect(s.redis.hashes.size).toBe(0);
    expect(s.redis.sets.get(registrationIndexKey)?.size ?? 0).toBe(0);
    const restarted = createRegistrations({
      store: s.store,
      registrants: REGISTRANTS,
      now: s.time.now,
    });
    expect((await restarted.published()).entities).toEqual([]);
  });

  it('🔴 a lease seen expired stays expired across a store blip, even when its delete failed', async () => {
    const s = setup();
    await s.registrations.register(WIDE_CLIENT, OTHER_URN, wideBody());
    s.time.advance(LEASE_TTL_SECONDS * 1000 + 1);
    s.redis.state.failWrites = true; // the delete fails; the record stays
    expect((await s.registrations.published()).entities).toEqual([]);
    expect(s.redis.hashes.size).toBe(1);
    s.redis.state.failWrites = false;
    // A blip: the store's recovery moves the freeze anchor to now.
    s.redis.state.fail = true;
    await expect(s.registrations.published()).rejects.toThrow();
    s.redis.state.fail = false;
    s.time.advance(1000);
    expect((await s.registrations.published()).entities).toEqual([]);
    // And the retried delete collected it.
    expect(s.redis.hashes.size).toBe(0);
  });

  it('a lease live at an outage stays frozen through it (the positive control)', async () => {
    const s = setup();
    await s.registrations.register(WIDE_CLIENT, OTHER_URN, wideBody());
    s.time.advance(60_000);
    s.redis.state.fail = true;
    await expect(s.registrations.published()).rejects.toThrow();
    s.time.advance(10 * 60_000);
    s.redis.state.fail = false;
    expect((await s.registrations.published()).entities.map((e) => e.urn)).toEqual([OTHER_URN]);
    expect(s.redis.hashes.size).toBe(1);
  });

  it('🔴 a failed delete never revives the other expired leases, in that pass or the next', async () => {
    const shared = fakeSysRedis();
    const store = createRedisRegistrationStore(shared.client, (p) => p);
    const time = clock();
    const owner = createRegistrations({ store, registrants: REGISTRANTS, now: time.now });
    let failNext = false;
    const flaky: RegistrationStore = {
      ...store,
      remove: async (urn, expected) => {
        if (failNext) {
          failNext = false;
          throw new Error('delete failed');
        }
        return store.remove(urn, expected);
      },
    };
    const lines: string[] = [];
    // Started with the owner, so it judges the leases expired once the TTL has passed.
    const watcher = createRegistrations({
      store: flaky,
      registrants: REGISTRANTS,
      now: time.now,
      log: (l) => lines.push(l),
    });
    const urns = ['a1', 'a2', 'a3'].map((n) => `urn:apps.civitai.com:service/${n}@1`);
    for (const urn of urns) {
      expect((await owner.register(WIDE_CLIENT, urn, wideBody())).status).toBe(201);
    }
    time.advance(LEASE_TTL_SECONDS * 1000 + 1);
    failNext = true; // the FIRST delete of the pass throws
    expect((await watcher.published()).entities).toEqual([]);
    expect(lines.filter((l) => /delete failed/.test(l))).toHaveLength(1);
    time.advance(1000);
    expect((await watcher.published()).entities).toEqual([]);
    // The failed delete was retried: nothing is left.
    expect(shared.hashes.size).toBe(0);
  });

  it('sweep collects expired records with no subscriber reading them', async () => {
    const s = setup();
    await s.registrations.register(WIDE_CLIENT, OTHER_URN, wideBody());
    await s.registrations.sweep();
    expect(s.redis.hashes.size).toBe(1);
    s.time.advance(LEASE_TTL_SECONDS * 1000 + 1);
    await s.registrations.sweep();
    expect(s.redis.hashes.size).toBe(0);
  });

  it('a "not published" line is logged once per record, not every poll', async () => {
    const s = setup();
    const lines: string[] = [];
    await s.registrations.register(WIDE_CLIENT, OTHER_URN, wideBody());
    const narrowed = createRegistrations({
      store: s.store,
      registrants: new Map([[SEARCH_CLIENT, REGISTRANTS.get(SEARCH_CLIENT)!]]),
      now: s.time.now,
      log: (l) => lines.push(l),
    });
    await narrowed.published();
    await narrowed.published();
    await narrowed.published();
    expect(lines).toHaveLength(1);
    // A changed record logs again.
    await s.registrations.register(WIDE_CLIENT, OTHER_URN, wideBody({ name: 'changed' }));
    await narrowed.published();
    expect(lines).toHaveLength(2);
  });
});

describe('takeover vs a concurrent heartbeat', () => {
  it('🔴 a heartbeat landing between the takeover read and its write wins; the takeover is 409', async () => {
    const shared = fakeSysRedis();
    const store = createRedisRegistrationStore(shared.client, (p) => p);
    const time = clock();
    const early = createRegistrations({ store, registrants: REGISTRANTS, now: time.now });
    // The process the owner's heartbeat lands on, started only once the lease has expired.
    const procs: { late?: ReturnType<typeof createRegistrations> } = {};
    let leaseId = '';
    let beat: { status: number } | undefined;
    const racing: RegistrationStore = {
      ...store,
      remove: async (urn, expected) => {
        beat ??= await procs.late!.heartbeat(SEARCH_CLIENT, APP_SEARCH_URN, { leaseId });
        return store.remove(urn, expected);
      },
    };
    // The taking-over process started at the same time as the owner's, so it judges the lease
    // expired below.
    const takeover = createRegistrations({
      store: racing,
      registrants: REGISTRANTS,
      now: time.now,
    });
    const first = await early.register(SEARCH_CLIENT, APP_SEARCH_URN, searchBody());
    leaseId = (first.body as { leaseId: string }).leaseId;
    time.advance(LEASE_TTL_SECONDS * 1000 + 1);
    // A process started just now still holds the lease frozen-live, and takes the owner's heartbeat.
    procs.late = createRegistrations({ store, registrants: REGISTRANTS, now: time.now });
    const r = await takeover.register(WIDE_CLIENT, APP_SEARCH_URN, wideBody());
    expect(beat?.status).toBe(200);
    expect(r.status).toBe(409);
    expect((r.body as { message: string }).message).toMatch(/concurrently/);
    const kept = await store.get(APP_SEARCH_URN);
    expect([kept?.clientId, kept?.leaseId]).toEqual([SEARCH_CLIENT, leaseId]);
  });

  it('with no heartbeat in between, the same takeover succeeds (the positive control)', async () => {
    const s = setup();
    await s.registrations.register(SEARCH_CLIENT, APP_SEARCH_URN, searchBody());
    s.time.advance(LEASE_TTL_SECONDS * 1000 + 1);
    expect((await s.registrations.register(WIDE_CLIENT, APP_SEARCH_URN, wideBody())).status).toBe(
      201
    );
  });
});

describe('the registration entity', () => {
  it('is a service@v1 entity of kind registration, oauth bearer, versioned by its path', () => {
    const e = registrationEntity('https://registry.example/registrations/v1');
    expect(e.urn).toBe('urn:apps.civitai.com:service/registration@1');
    expect(e.schemas).toEqual([SERVICE_SCHEMA]);
    expect(e.body).toMatchObject({
      kind: 'registration',
      endpoint: 'https://registry.example/registrations/v1',
      auth: { required: true, scheme: 'bearer', tokens: ['oauth'] },
      api: { version: 'v1' },
    });
  });

  it('is published only with a registration URL, which must be https', () => {
    const urns = (opts: object) =>
      buildEntities(NO_APPS, { ...ENV, ...opts })
        .get(SERVICE_SCHEMA)!
        .map((e) => e.urn);
    expect(urns({})).not.toContain(REGISTRATION_URN);
    expect(urns({ registrationUrl: 'https://registry.example/registrations/v1' })).toContain(
      REGISTRATION_URN
    );
    expect(parseRegistrationUrl(undefined)).toBeUndefined();
    expect(() => parseRegistrationUrl('http://registry.example/registrations/v1')).toThrow(
      /REGISTRY_ADAPTER_REGISTRATION_URL/
    );
  });
});

describe('the system Redis store', () => {
  it('🔴 writes no TTL, under the system key prefix, and reads the HA Buffers back', async () => {
    const s = setup();
    await s.registrations.register(WIDE_CLIENT, OTHER_URN, wideBody());
    expect(registrationKey(OTHER_URN)).toMatch(
      /^system:registry-adapter:registrations:[0-9a-f]{32}$/
    );
    expect(registrationIndexKey).toBe('system:registry-adapter:registrations:index');
    expect([...s.redis.hashes.keys()]).toEqual([registrationKey(OTHER_URN)]);
    const listed = await s.store.list();
    expect(listed.map((r) => [r.urn, r.clientId])).toEqual([[OTHER_URN, WIDE_CLIENT]]);
  });

  it('a list that cannot be read throws; a hash it did not write whole is skipped', async () => {
    const r = fakeSysRedis();
    const store: RegistrationStore = createRedisRegistrationStore(r.client, (p) => p);
    r.sets.set(registrationIndexKey, new Set([OTHER_URN]));
    r.hashes.set(registrationKey(OTHER_URN), new Map([['urn', OTHER_URN]]));
    expect(await store.list()).toEqual([]);
    r.state.fail = true;
    await expect(store.list()).rejects.toThrow();
  });
});
