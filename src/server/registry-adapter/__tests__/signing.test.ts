import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { EntitySets } from '~/server/registry-adapter/entities';
import {
  APP_CATALOG_URN,
  RUNTIME_URN,
  buildEntities,
  buildEntitiesPerRead,
} from '~/server/registry-adapter/entities';
import { decodeEvent, encodeEvent } from '~/server/registry-adapter/grpc';
import type { Entity } from '~/server/registry-adapter/protocol';
import { diffServed, servedSet } from '~/server/registry-adapter/cursor';
import { sseFrame } from '~/server/registry-adapter/serve';
import type { SeqRecord, SigningSeqStore } from '~/server/registry-adapter/signing';
import {
  createEntitySigner,
  jwkThumbprint,
  nextSeq,
  parseSigningConfig,
  signEntity,
  signingKeyFromSeed,
  signingPublication,
  verifyEntity,
} from '~/server/registry-adapter/signing';
import { APP_SCHEMA, SERVICE_SCHEMA } from '~/server/registry-adapter/urn';
import { LIVE_JWKS, LIVE_SIGNED_ENTITY } from './signing.fixture';

/** A fresh Ed25519 key, made in the test: its seed as the env var takes it, and its public `x`. */
function testKey() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const d = privateKey.export({ format: 'jwk' }).d as string;
  const x = publicKey.export({ format: 'jwk' }).x as string;
  return { seed: d, x };
}

function loadedKey() {
  const { seed, x } = testKey();
  const config = parseSigningConfig({ REGISTRY_ADAPTER_SIGNING_KEY: seed });
  if (!config.key) throw new Error('test key did not load');
  return { key: config.key, x };
}

const service = (body: unknown, urn = 'urn:apps.civitai.com:service/app-test@1'): Entity => ({
  urn,
  schemas: [SERVICE_SCHEMA],
  rev: 'rev-1',
  body,
});

/** An in-memory seq store; `fail` makes every call throw, as an unreachable cache would. */
function memoryStore() {
  const records = new Map<string, SeqRecord>();
  const state = { fail: false, gets: 0, puts: 0 };
  const store: SigningSeqStore = {
    async get(urn) {
      state.gets++;
      if (state.fail) throw new Error('cache unavailable');
      return records.get(urn) ?? null;
    },
    async put(urn, record) {
      state.puts++;
      if (state.fail) throw new Error('cache unavailable');
      records.set(urn, record);
    },
  };
  return { store, records, state };
}

const seqOf = (e: Entity) => (e.meta?.signing as { seq: string } | undefined)?.seq;
const jwsOf = (e: Entity) => (e.meta?.signing as { jws: string } | undefined)?.jws;

describe('parseSigningConfig', () => {
  it('loads a base64url 32-byte seed; its kid is the RFC 7638 thumbprint of its public key', () => {
    const { seed, x } = testKey();
    const config = parseSigningConfig({ REGISTRY_ADAPTER_SIGNING_KEY: seed });
    expect(config.warnings).toEqual([]);
    expect(config.key?.publicJwk).toEqual({
      kty: 'OKP',
      crv: 'Ed25519',
      x,
      kid: jwkThumbprint(x),
      alg: 'EdDSA',
      use: 'sig',
    });
    expect(config.key?.kid).toBe(jwkThumbprint(x));
  });

  it('🔴 the thumbprint agrees with another implementation: the live signer kid', () => {
    const [jwk] = LIVE_JWKS.keys;
    expect(jwkThumbprint(jwk.x as string)).toBe('Egc5X4yEEgLmC-Y8hgEKDUFX9F9WW1EgJJT1FtX9oIQ');
  });

  it('derives the public key from the seed as RFC 8032 does (test 1) and signs its vector', () => {
    const seed = Buffer.from(
      '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60',
      'hex'
    );
    const key = signingKeyFromSeed(seed);
    expect(Buffer.from(key.publicJwk.x, 'base64url').toString('hex')).toBe(
      'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a'
    );
    expect(cryptoSign(null, Buffer.alloc(0), key.privateKey).toString('hex')).toBe(
      'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b'
    );
  });

  it('unset or empty: no key and no warning', () => {
    expect(parseSigningConfig({})).toEqual({ key: undefined, retired: [], warnings: [] });
    expect(parseSigningConfig({ REGISTRY_ADAPTER_SIGNING_KEY: '' })).toEqual({
      key: undefined,
      retired: [],
      warnings: [],
    });
  });

  it.each([
    ['too short', 'abc'],
    ['33 bytes', Buffer.alloc(33, 7).toString('base64url')],
    ['31 bytes', Buffer.alloc(31, 7).toString('base64url')],
    ['standard base64 alphabet', `${'+'.repeat(42)}A`],
    ['a PEM', '-----BEGIN PRIVATE KEY-----'],
  ])('🔴 malformed (%s): no key, a warning that never quotes it, and no throw', (_n, raw) => {
    const config = parseSigningConfig({ REGISTRY_ADAPTER_SIGNING_KEY: raw });
    expect(config.key).toBeUndefined();
    expect(config.warnings).toHaveLength(1);
    expect(config.warnings[0]).not.toContain(raw);
  });

  it('lists retired public keys, skipping a malformed one and the current key', () => {
    const current = testKey();
    const old = testKey();
    const config = parseSigningConfig({
      REGISTRY_ADAPTER_SIGNING_KEY: current.seed,
      REGISTRY_ADAPTER_SIGNING_RETIRED_KEYS: ` ${old.x} ,not-a-key,${current.x},,${old.x}`,
    });
    expect(config.retired.map((k) => k.kid)).toEqual([jwkThumbprint(old.x)]);
    expect(config.retired[0]).toMatchObject({ kty: 'OKP', crv: 'Ed25519', x: old.x, use: 'sig' });
    expect(config.warnings).toEqual([
      'REGISTRY_ADAPTER_SIGNING_RETIRED_KEYS entry 2 is not a base64url 32-byte key; skipped',
    ]);
  });
});

describe('signingPublication', () => {
  it('serves the JWKS under the resource URL, current key first, then the retired ones', () => {
    const { key } = loadedKey();
    const old = testKey();
    const [retired] = parseSigningConfig({ REGISTRY_ADAPTER_SIGNING_RETIRED_KEYS: old.x }).retired;
    const pub = signingPublication(key, [retired], 'https://registry-origin.example/');
    expect(pub.resource).toBe('https://registry-origin.example');
    expect(pub.jwksUri).toBe('https://registry-origin.example/.well-known/jwks.json');
    expect(pub.jwks.keys.map((k) => k.kid)).toEqual([key.kid, jwkThumbprint(old.x)]);
  });

  it('without a resource URL, under https://{iss}', () => {
    const { key } = loadedKey();
    expect(signingPublication(key, []).jwksUri).toBe(
      'https://apps.civitai.com/.well-known/jwks.json'
    );
  });
});

describe('signEntity and verifyEntity', () => {
  it('🔴 a signed entity verifies against its JWKS (round trip)', () => {
    const { key } = loadedKey();
    const signed = signEntity(service({ name: 'x', n: 1.5 }), '2026-12-05T21:00:00.000Z', key);
    expect(seqOf(signed)).toBe('2026-12-05T21:00:00.000Z');
    expect(verifyEntity(signed, { keys: [key.publicJwk] })).toEqual({
      ok: true,
      iss: 'apps.civitai.com',
      kid: key.kid,
      seq: '2026-12-05T21:00:00.000Z',
    });
  });

  it('the JWS is detached, and its protected header is exactly { alg, iss, kid }', () => {
    const { key } = loadedKey();
    const [header, payload, signature] = jwsOf(signEntity(service({}), 's1', key))!.split('.');
    expect(payload).toBe('');
    expect(signature.length).toBeGreaterThan(0);
    expect(Buffer.from(header, 'base64url').toString('utf8')).toBe(
      `{"alg":"EdDSA","iss":"apps.civitai.com","kid":"${key.kid}"}`
    );
  });

  it('keeps any other meta and the rest of the entity as it was', () => {
    const { key } = loadedKey();
    const e = { ...service({ a: 1 }), meta: { other: true } };
    const signed = signEntity(e, 's1', key);
    expect(signed).toMatchObject({ urn: e.urn, schemas: e.schemas, rev: e.rev, body: e.body });
    expect(signed.meta?.other).toBe(true);
    expect(e.meta).toEqual({ other: true });
  });

  it('🔴 accepts the live entity another implementation signed', () => {
    expect(verifyEntity(LIVE_SIGNED_ENTITY, LIVE_JWKS)).toEqual({
      ok: true,
      iss: 'schemas.civitai.com',
      kid: 'Egc5X4yEEgLmC-Y8hgEKDUFX9F9WW1EgJJT1FtX9oIQ',
      seq: '2026-11-16T15:00:00.000Z',
    });
  });

  const live = LIVE_SIGNED_ENTITY;
  const liveSigning = live.meta!.signing as { seq: string; jws: string };
  it.each<[string, Entity, { keys: Array<Record<string, unknown>> }, string]>([
    [
      'a mutated body',
      { ...live, body: { ...(live.body as object), name: 'Schema search!' } },
      LIVE_JWKS,
      'bad signature',
    ],
    ['a mutated rev', { ...live, rev: '7438c3d812db34c2' }, LIVE_JWKS, 'bad signature'],
    [
      'a mutated schemas',
      { ...live, schemas: ['urn:schema:civitai.com:service@v2'] },
      LIVE_JWKS,
      'bad signature',
    ],
    [
      'a changed seq',
      { ...live, meta: { signing: { ...liveSigning, seq: '2026-11-16T15:00:00.001Z' } } },
      LIVE_JWKS,
      'bad signature',
    ],
    [
      'a dropped seq',
      { ...live, meta: { signing: { jws: liveSigning.jws } } },
      LIVE_JWKS,
      'no seq',
    ],
    [
      'a wrong kid',
      live,
      { keys: [{ ...LIVE_JWKS.keys[0], kid: 'some-other-key' }] },
      'no key Egc5X4yEEgLmC-Y8hgEKDUFX9F9WW1EgJJT1FtX9oIQ',
    ],
    [
      'the right kid on another key',
      live,
      { keys: [{ ...LIVE_JWKS.keys[0], x: testKey().x }] },
      'bad signature',
    ],
    [
      'an attached payload',
      {
        ...live,
        meta: { signing: { ...liveSigning, jws: liveSigning.jws.replace('..', '.e30.') } },
      },
      LIVE_JWKS,
      'not a detached compact JWS',
    ],
    [
      'a URN of another namespace',
      { ...live, urn: 'urn:apps.civitai.com:services/search' },
      LIVE_JWKS,
      'iss schemas.civitai.com not trusted for apps.civitai.com',
    ],
    ['no meta', { ...live, meta: undefined }, LIVE_JWKS, 'unsigned'],
  ])('🔴 refuses the live entity with %s', (_name, entity, jwks, reason) => {
    expect(verifyEntity(entity, jwks)).toEqual({ ok: false, reason });
  });
});

describe('nextSeq', () => {
  const t = Date.parse('2026-12-05T21:00:00.000Z');
  it('is the current time, fixed-width, when nothing was issued or the clock is past it', () => {
    expect(nextSeq(undefined, t)).toBe('2026-12-05T21:00:00.000Z');
    expect(nextSeq('2026-12-05T20:59:59.999Z', t)).toBe('2026-12-05T21:00:00.000Z');
    expect(nextSeq(undefined, Date.parse('2026-01-02T03:04:05Z'))).toBe('2026-01-02T03:04:05.000Z');
  });

  it('🔴 is one millisecond past the stored seq when the clock reads at or before it', () => {
    expect(nextSeq('2026-12-05T21:00:00.000Z', t)).toBe('2026-12-05T21:00:00.001Z');
    expect(nextSeq('2026-12-05T22:30:00.999Z', t)).toBe('2026-12-05T22:30:01.000Z');
  });
});

describe('createEntitySigner', () => {
  const T0 = Date.parse('2026-12-05T21:00:00.000Z');

  it('🔴 an unchanged entity keeps its seq across builds and across a restart', async () => {
    const { key } = loadedKey();
    const mem = memoryStore();
    let now = T0;
    const first = createEntitySigner({ key, store: mem.store, now: () => now });
    const a = await first.sign(service({ name: 'x' }));
    now += 60_000;
    const b = await first.sign(service({ name: 'x' }));
    // A new process (a restart): only the store carries the seq over.
    const restarted = createEntitySigner({ key, store: mem.store, now: () => now + 60_000 });
    const c = await restarted.sign(service({ name: 'x' }));
    expect([seqOf(a), seqOf(b), seqOf(c)]).toEqual([
      '2026-12-05T21:00:00.000Z',
      '2026-12-05T21:00:00.000Z',
      '2026-12-05T21:00:00.000Z',
    ]);
    expect(jwsOf(c)).toBe(jwsOf(a));
    expect(mem.state.puts).toBe(1);
    // The second build of the same process read nothing from the store.
    expect(mem.state.gets).toBe(2);
  });

  it('🔴 a changed entity gets a larger seq', async () => {
    const { key } = loadedKey();
    const mem = memoryStore();
    let now = T0;
    const signer = createEntitySigner({ key, store: mem.store, now: () => now });
    const a = await signer.sign(service({ name: 'x' }));
    now += 1500;
    const b = await signer.sign({ ...service({ name: 'y' }), rev: 'rev-2' });
    expect(seqOf(a)).toBe('2026-12-05T21:00:00.000Z');
    expect(seqOf(b)).toBe('2026-12-05T21:00:01.500Z');
    expect(seqOf(b)! > seqOf(a)!).toBe(true);
  });

  it('🔴 the clock going backwards still gives a larger seq', async () => {
    const { key } = loadedKey();
    const mem = memoryStore();
    let now = T0;
    const signer = createEntitySigner({ key, store: mem.store, now: () => now });
    const a = await signer.sign(service({ name: 'x' }));
    now -= 3_600_000;
    const b = await signer.sign(service({ name: 'y' }));
    expect(seqOf(b)).toBe('2026-12-05T21:00:00.001Z');
    expect(seqOf(b)! > seqOf(a)!).toBe(true);
    expect(mem.records.get(b.urn)?.seq).toBe('2026-12-05T21:00:00.001Z');
  });

  it('🔴 the store down: sent unsigned, never throws, logged once, signed once it is back', async () => {
    const { key } = loadedKey();
    const mem = memoryStore();
    mem.state.fail = true;
    const log = vi.fn();
    const signer = createEntitySigner({ key, store: mem.store, now: () => T0, log });
    const e = service({ name: 'x' });
    const a = await signer.sign(e);
    const b = await signer.sign(e);
    expect(a).toBe(e);
    expect(b).toBe(e);
    expect(a.meta).toBeUndefined();
    expect(log).toHaveBeenCalledTimes(1);
    mem.state.fail = false;
    const c = await signer.sign(e);
    expect(seqOf(c)).toBe('2026-12-05T21:00:00.000Z');
    expect(verifyEntity(c, { keys: [key.publicJwk] }).ok).toBe(true);
  });

  it('a body the canonical form cannot hold: sent unsigned, no throw', async () => {
    const { key } = loadedKey();
    const signer = createEntitySigner({ key, store: memoryStore().store, now: () => T0 });
    const e = service({ bad: '\ud800' });
    expect(await signer.sign(e)).toBe(e);
  });

  it('signSets signs the service entities only, and changes nothing it was given', async () => {
    const { key } = loadedKey();
    const signer = createEntitySigner({ key, store: memoryStore().store, now: () => T0 });
    const sets = buildEntities([], { baseUrl: 'https://site.example' });
    sets.unavailable = new Set(['x']);
    const services = sets.get(SERVICE_SCHEMA)!;
    const appList = sets.get(APP_SCHEMA)!;
    const out = await signer.signSets(sets);
    expect(out).not.toBe(sets);
    expect(out.unavailable).toBe(sets.unavailable);
    expect(sets.get(SERVICE_SCHEMA)).toBe(services);
    expect(services.every((e) => e.meta === undefined)).toBe(true);
    expect(out.get(APP_SCHEMA)).toBe(appList);
    const signed = out.get(SERVICE_SCHEMA)!;
    expect(signed.map((e) => e.urn)).toEqual(services.map((e) => e.urn));
    expect(signed.map((e) => e.urn)).toEqual(
      expect.arrayContaining([RUNTIME_URN, APP_CATALOG_URN])
    );
    for (const e of signed) {
      expect(verifyEntity(e, { keys: [key.publicJwk] })).toMatchObject({ ok: true });
    }
    for (const [schema, list] of out) {
      if (schema !== SERVICE_SCHEMA) expect(list.every((e) => e.meta === undefined)).toBe(true);
    }
  });
});

describe('buildEntitiesPerRead with signing', () => {
  it('signs each build once, however many polls ask during it', async () => {
    const apps: never[] = [];
    const sign = vi.fn(async (sets: EntitySets) => sets);
    const read = buildEntitiesPerRead(async () => apps, { baseUrl: 'https://site.example' }, sign);
    const [a, b] = await Promise.all([read(), read()]);
    expect(a).toBe(b);
    expect(sign).toHaveBeenCalledTimes(1);
  });

  it('a signing that rejects serves the unsigned build', async () => {
    const read = buildEntitiesPerRead(
      async () => [],
      { baseUrl: 'https://site.example' },
      async () => {
        throw new Error('boom');
      }
    );
    const sets = await read();
    expect(sets.get(SERVICE_SCHEMA)!.every((e) => e.meta === undefined)).toBe(true);
  });
});

describe('the bindings carry meta', () => {
  const { key } = loadedKey();
  const unsigned = service({ name: 'x' });
  const signed = signEntity(unsigned, '2026-12-05T21:00:00.000Z', key);

  it('🔴 gRPC: a signed entity carries Entity.meta, and the consumer verifies it', () => {
    const decoded = decodeEvent(encodeEvent({ type: 'upsert', entity: signed, cursor: 'c' }));
    expect(decoded).toEqual({ type: 'upsert', entity: signed, cursor: 'c' });
    if (decoded?.type !== 'upsert') throw new Error('not an upsert');
    expect(verifyEntity(decoded.entity, { keys: [key.publicJwk] }).ok).toBe(true);
  });

  it('gRPC: an unsigned entity has no Entity.meta, byte for byte as before', () => {
    const bytes = encodeEvent({ type: 'upsert', entity: unsigned, cursor: 'c' });
    expect(decodeEvent(bytes)).toEqual({ type: 'upsert', entity: unsigned, cursor: 'c' });
    expect(bytes.toString('hex')).toBe(
      encodeEvent({
        type: 'upsert',
        entity: { urn: unsigned.urn, schemas: unsigned.schemas, rev: 'rev-1', body: unsigned.body },
        cursor: 'c',
      }).toString('hex')
    );
    expect(bytes.length).toBeLessThan(
      encodeEvent({ type: 'upsert', entity: signed, cursor: 'c' }).length
    );
  });

  it('🔴 SSE: a signed entity carries meta, and the consumer verifies it', () => {
    const frame = sseFrame({ type: 'upsert', entity: signed, cursor: '' });
    const data = JSON.parse(frame.split('\ndata: ')[1]) as { entity: Entity };
    expect(data.entity.meta).toEqual(signed.meta);
    expect(verifyEntity(data.entity, { keys: [key.publicJwk] }).ok).toBe(true);
  });

  it('SSE: an unsigned entity has no meta field', () => {
    expect(sseFrame({ type: 'upsert', entity: unsigned, cursor: '' })).toBe(
      'event: upsert\nid:\ndata: {"entity":{"urn":"urn:apps.civitai.com:service/app-test@1","schemas":["urn:schema:apps.civitai.com:service@v1"],"rev":"rev-1","body":{"name":"x"}},"cursor":""}\n\n'
    );
  });
});

describe('a meta change is re-sent', () => {
  const { key } = loadedKey();
  const unsigned = service({ name: 'x' });
  const signed = signEntity(unsigned, '2026-12-05T21:00:00.000Z', key);

  it('🔴 an entity signed with no rev change is an upsert to a consumer that held it unsigned', () => {
    const before = new Map(servedSet(SERVICE_SCHEMA, [unsigned]).entries);
    expect(diffServed(before, [signed])).toEqual([{ upsert: signed }]);
  });

  it('🔴 re-signed with another key, likewise', () => {
    const other = signEntity(unsigned, '2026-12-05T21:00:00.000Z', loadedKey().key);
    const before = new Map(servedSet(SERVICE_SCHEMA, [signed]).entries);
    expect(diffServed(before, [other])).toEqual([{ upsert: other }]);
    expect(diffServed(before, [signed])).toEqual([]);
  });

  it('an unsigned entity is recorded by its rev alone, as before signing (invariant)', () => {
    expect(servedSet(SERVICE_SCHEMA, [unsigned]).entries).toEqual([
      ['urn:apps.civitai.com:service/app-test@1', 'rev-1'],
    ]);
  });
});
