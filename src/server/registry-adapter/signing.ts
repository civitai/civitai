/**
 * The registry spec's signing extension, as an ORIGIN serves it: `meta.signing` on the entities
 * this adapter originates, and the keys a consumer checks them with.
 *
 *   - Only `service@v1` entities ({@link SIGNED_SCHEMAS}) are signed for now. Every other entity is
 *     sent exactly as before, with no `meta`.
 *   - `meta.signing` is `{ seq, jws }`. The JWS is compact with a DETACHED payload
 *     (`header..signature`, RFC 7515 appendix F); its protected header is
 *     `{ alg: "EdDSA", iss: "apps.civitai.com", kid }`, `kid` the key's RFC 7638 thumbprint. The
 *     payload is the RFC 8785 canonical JSON (`jcs.ts`) of `{ urn, schemas, rev, body, seq }`.
 *   - `seq` is a fixed-width UTC ISO 8601 time (`2026-12-05T21:00:00.000Z`), compared bytewise. It
 *     is kept per URN with a hash of what it was issued for ({@link SigningSeqStore}), so an
 *     unchanged entity is signed again with the same `seq` (by any process, after any restart) and a
 *     changed one gets a later one: the current time, or one millisecond past the stored `seq` when
 *     the clock reads earlier than it ({@link nextSeq}).
 *   - FAIL OPEN: no key, a malformed key, or a `seq` store that cannot be read or written leaves
 *     the entity UNSIGNED, as it was before signing existed, and is logged once; signing never
 *     stops the adapter or a stream. An unsigned entity is valid to the spec ("treated as
 *     unsigned").
 *   - Deletes are not signed. The spec allows an origin to sign its own; an unsigned `Delete`
 *     means the entity left the stream, which is what a service entity's delete here is (its
 *     endpoint setting was removed, or a consumer resumed from a set that held it).
 *   - Keys: {@link signingPublication} is what the HTTP binding serves (`serve.ts`): the JWKS of the
 *     current key and every retired one, and the protected resource metadata's `jwks_uri` and
 *     `resource_signing_alg_values_supported`.
 *
 * Ed25519 is Node's own (`crypto.sign(null, …)`); nothing here depends on a JOSE library.
 */
import type { KeyObject } from 'node:crypto';
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import type { EntitySets } from '~/server/registry-adapter/entities';
import { canonicalJson } from '~/server/registry-adapter/jcs';
import type { Entity } from '~/server/registry-adapter/protocol';
import { sha256Hex } from '~/server/registry-adapter/release';
import { REGISTRY_NAMESPACE, SERVICE_SCHEMA, urnNamespace } from '~/server/registry-adapter/urn';

/** The signer's domain, a JWS's `iss`: this adapter's namespace, the one a consumer trusts it for. */
export const SIGNING_ISSUER = REGISTRY_NAMESPACE;
export const SIGNING_ALG = 'EdDSA';
/** Where the JWKS is served (`serve.ts`). */
export const JWKS_PATH = '/.well-known/jwks.json';
/** The schemas whose entities are signed. */
export const SIGNED_SCHEMAS: ReadonlySet<string> = new Set([SERVICE_SCHEMA]);

/** `meta.signing` of a signed entity. */
export type EntitySigning = { seq: string; jws: string };

/** One public key of the JWKS (RFC 7517, RFC 8037). */
export type PublicJwk = {
  kty: 'OKP';
  crv: 'Ed25519';
  x: string;
  kid: string;
  alg: typeof SIGNING_ALG;
  use: 'sig';
};

export type SigningKey = { privateKey: KeyObject; kid: string; publicJwk: PublicJwk };

const b64url = (data: Buffer | string) => Buffer.from(data).toString('base64url');

/**
 * 32 bytes as unpadded base64url (43 characters; a trailing `=` padding is accepted), the form a
 * dotnet registry's `privateKey` and public keys take. Null for anything else.
 */
function decodeKey32(raw: string): Buffer | null {
  const text = raw.trim().replace(/=+$/, '');
  if (!/^[A-Za-z0-9_-]{43}$/.test(text)) return null;
  const bytes = Buffer.from(text, 'base64url');
  return bytes.length === 32 ? bytes : null;
}

/** RFC 7638 thumbprint of an Ed25519 public key (`x`, base64url): the `kid` it is published as. */
export function jwkThumbprint(x: string): string {
  return b64url(
    createHash('sha256').update(`{"crv":"Ed25519","kty":"OKP","x":"${x}"}`, 'ascii').digest()
  );
}

function publicJwk(x: string): PublicJwk {
  return { kty: 'OKP', crv: 'Ed25519', x, kid: jwkThumbprint(x), alg: SIGNING_ALG, use: 'sig' };
}

// PKCS#8 for an Ed25519 private key is this fixed prefix followed by the 32-byte seed (RFC 8410).
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

/** The signing key of a 32-byte Ed25519 seed. */
export function signingKeyFromSeed(seed: Buffer): SigningKey {
  const privateKey = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const x = createPublicKey(privateKey).export({ format: 'jwk' }).x;
  if (typeof x !== 'string') throw new Error('no public key');
  const jwk = publicJwk(x);
  return { privateKey, kid: jwk.kid, publicJwk: jwk };
}

/**
 * The signing configuration from the environment: `REGISTRY_ADAPTER_SIGNING_KEY`, a base64url
 * 32-byte Ed25519 seed, and `REGISTRY_ADAPTER_SIGNING_RETIRED_KEYS`, comma-separated base64url
 * 32-byte public keys still listed in the JWKS. Never throws: an unset key is no signing, a
 * malformed one is no signing with a warning, and a malformed retired key is skipped with one.
 * A warning never quotes a value.
 */
export function parseSigningConfig(env: Readonly<Record<string, string | undefined>>): {
  key?: SigningKey;
  retired: PublicJwk[];
  warnings: string[];
} {
  const warnings: string[] = [];
  let key: SigningKey | undefined;
  const raw = env.REGISTRY_ADAPTER_SIGNING_KEY;
  if (raw !== undefined && raw.trim() !== '') {
    const seed = decodeKey32(raw);
    if (!seed) {
      warnings.push('REGISTRY_ADAPTER_SIGNING_KEY is not a base64url 32-byte key; not signing');
    } else {
      try {
        key = signingKeyFromSeed(seed);
      } catch {
        warnings.push('REGISTRY_ADAPTER_SIGNING_KEY could not be loaded; not signing');
      }
    }
  }
  const retired: PublicJwk[] = [];
  const seen = new Set(key ? [key.kid] : []);
  const parts = (env.REGISTRY_ADAPTER_SIGNING_RETIRED_KEYS ?? '').split(',');
  parts.forEach((part, i) => {
    if (part.trim() === '') return;
    const bytes = decodeKey32(part);
    if (!bytes) {
      warnings.push(
        `REGISTRY_ADAPTER_SIGNING_RETIRED_KEYS entry ${
          i + 1
        } is not a base64url 32-byte key; skipped`
      );
      return;
    }
    const jwk = publicJwk(b64url(bytes));
    if (seen.has(jwk.kid)) return;
    seen.add(jwk.kid);
    retired.push(jwk);
  });
  return { key, retired, warnings };
}

/** What the HTTP binding serves for the keys (`serve.ts`). */
export type SigningPublication = {
  /** The protected resource metadata's `resource` when no auth resource is configured. */
  resource: string;
  jwksUri: string;
  jwks: { keys: PublicJwk[] };
};

/**
 * The keys' publication: the JWKS (current key first, then the retired ones) at {@link JWKS_PATH}
 * under this source's public URL, `REGISTRY_ADAPTER_RESOURCE_URL` when it is set, else
 * `https://{iss}` (the spec puts a signer's metadata at `https://{iss}/.well-known/…`).
 */
export function signingPublication(
  key: SigningKey,
  retired: readonly PublicJwk[],
  resourceUrl?: string
): SigningPublication {
  const base = (resourceUrl?.trim() || `https://${SIGNING_ISSUER}`).replace(/\/+$/, '');
  return {
    resource: base,
    jwksUri: `${base}${JWKS_PATH}`,
    jwks: { keys: [key.publicJwk, ...retired] },
  };
}

/** The bytes a signature covers: the canonical JSON of `{ urn, schemas, rev, body, seq }`. */
function entityPayload(entity: Entity, seq: string): string {
  return canonicalJson({
    urn: entity.urn,
    schemas: entity.schemas,
    rev: entity.rev,
    body: entity.body,
    seq,
  });
}

/** `entity` with `meta.signing` for `seq`, signed with `key`. Throws when it cannot be signed. */
export function signEntity(entity: Entity, seq: string, key: SigningKey): Entity {
  const header = b64url(JSON.stringify({ alg: SIGNING_ALG, iss: SIGNING_ISSUER, kid: key.kid }));
  const input = `${header}.${b64url(entityPayload(entity, seq))}`;
  const signature = sign(null, Buffer.from(input, 'ascii'), key.privateKey);
  const signing: EntitySigning = { seq, jws: `${header}..${b64url(signature)}` };
  return { ...entity, meta: { ...entity.meta, signing } };
}

export type Verification =
  | { ok: true; iss: string; kid: string; seq: string }
  | { ok: false; reason: string };

/**
 * Checks an entity's `meta.signing` as the spec's "Verifying" steps 1 to 3 do, against a JWKS the
 * caller already holds (step 4, refusing a lower `seq` than one accepted, is the caller's: it needs
 * the history). `trust` decides whether `iss` may sign for the URN's namespace; by default a
 * domain namespace is trusted for its own domain only.
 */
export function verifyEntity(
  entity: Entity,
  jwks: { keys: ReadonlyArray<Record<string, unknown>> },
  trust: (iss: string, namespace: string) => boolean = (iss, ns) =>
    iss.toLowerCase() === ns.toLowerCase()
): Verification {
  const signing = (entity.meta as { signing?: Partial<EntitySigning> } | undefined)?.signing;
  if (!signing) return { ok: false, reason: 'unsigned' };
  const { seq, jws } = signing;
  if (typeof seq !== 'string' || seq === '') return { ok: false, reason: 'no seq' };
  if (typeof jws !== 'string') return { ok: false, reason: 'no jws' };
  const parts = jws.split('.');
  if (parts.length !== 3 || parts[0] === '' || parts[1] !== '' || parts[2] === '') {
    return { ok: false, reason: 'not a detached compact JWS' };
  }
  let header: { alg?: unknown; iss?: unknown; kid?: unknown };
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'unreadable header' };
  }
  const { alg, iss, kid } = header ?? {};
  if (alg !== SIGNING_ALG) return { ok: false, reason: 'alg is not EdDSA' };
  if (typeof iss !== 'string' || iss === '') return { ok: false, reason: 'no iss' };
  if (typeof kid !== 'string' || kid === '') return { ok: false, reason: 'no kid' };
  const ns = urnNamespace(entity.urn);
  if (ns === null) return { ok: false, reason: 'no namespace' };
  if (!trust(iss, ns)) return { ok: false, reason: `iss ${iss} not trusted for ${ns}` };
  const jwk = jwks.keys.find((k) => k.kid === kid);
  if (!jwk || jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || typeof jwk.x !== 'string') {
    return { ok: false, reason: `no key ${kid}` };
  }
  let ok: boolean;
  try {
    const publicKey = createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: jwk.x },
      format: 'jwk',
    });
    const input = `${parts[0]}.${b64url(entityPayload(entity, seq))}`;
    ok = verify(null, Buffer.from(input, 'ascii'), publicKey, Buffer.from(parts[2], 'base64url'));
  } catch {
    return { ok: false, reason: 'cannot verify' };
  }
  return ok ? { ok: true, iss, kid, seq } : { ok: false, reason: 'bad signature' };
}

/**
 * A `seq` to issue after `stored` (the last one issued for the URN, if any) at `nowMs`: the current
 * time as a fixed-width UTC ISO string, or, when the clock reads at or before `stored`, one
 * millisecond past it, so a `seq` only grows. A stored value this module did not write is ignored.
 */
export function nextSeq(stored: string | undefined, nowMs: number): string {
  const now = new Date(nowMs).toISOString();
  if (stored === undefined || now > stored) return now;
  const storedMs = Date.parse(stored);
  if (Number.isNaN(storedMs) || new Date(storedMs).toISOString() !== stored) return now;
  return new Date(storedMs + 1).toISOString();
}

/** What a `seq` was issued for: a hash of the canonical `{ urn, schemas, rev, body }`. */
export const signedContentHash = (entity: Entity): string =>
  sha256Hex(
    canonicalJson({ urn: entity.urn, schemas: entity.schemas, rev: entity.rev, body: entity.body })
  );

/** The last `seq` issued per URN and the content it was issued for. */
export type SeqRecord = { contentHash: string; seq: string };
export interface SigningSeqStore {
  get(urn: string): Promise<SeqRecord | null>;
  put(urn: string, record: SeqRecord): Promise<void>;
}

export type EntitySigner = {
  /** `entity` signed, or `entity` unchanged when it cannot be (fail open). Never rejects. */
  sign(entity: Entity): Promise<Entity>;
  /**
   * `sets` with every entity of a {@link SIGNED_SCHEMAS} schema signed; a new map, `sets` itself
   * is never changed. Never rejects.
   */
  signSets(sets: EntitySets): Promise<EntitySets>;
};

/**
 * Signs entities with `key`, taking each `seq` from `store`. What it signed is remembered per URN
 * with its content hash, so the next read of an unchanged entity is signed again without a store
 * round trip (Ed25519 is deterministic, so the signature is the same). A failure leaves the entity
 * unsigned and is logged once until a signing succeeds again.
 */
export function createEntitySigner(opts: {
  key: SigningKey;
  store: SigningSeqStore;
  now?: () => number;
  log?: (line: string) => void;
}): EntitySigner {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? (() => undefined);
  const signed = new Map<string, { contentHash: string; meta: Entity['meta'] }>();
  let failing = false;

  async function sign(entity: Entity): Promise<Entity> {
    try {
      const contentHash = signedContentHash(entity);
      const known = signed.get(entity.urn);
      if (known?.contentHash === contentHash) return { ...entity, meta: known.meta };
      const stored = await opts.store.get(entity.urn);
      let seq: string;
      if (stored?.contentHash === contentHash) {
        seq = stored.seq;
      } else {
        seq = nextSeq(stored?.seq, now());
        await opts.store.put(entity.urn, { contentHash, seq });
      }
      const out = signEntity(entity, seq, opts.key);
      signed.set(entity.urn, { contentHash, meta: out.meta });
      failing = false;
      return out;
    } catch (err) {
      if (!failing) {
        failing = true;
        const why = err instanceof Error ? err.message : String(err);
        log(`signing failed (${why}); sending entities unsigned until it succeeds`);
      }
      return entity;
    }
  }

  return {
    sign,
    async signSets(sets) {
      const out: EntitySets = new Map(sets);
      if (sets.unavailable) out.unavailable = sets.unavailable;
      for (const schema of SIGNED_SCHEMAS) {
        const list = sets.get(schema);
        if (!list) continue;
        // One at a time: a store outage then fails, and is logged, in one place.
        const signedList: Entity[] = [];
        for (const e of list) signedList.push(await sign(e));
        out.set(schema, signedList);
      }
      return out;
    },
  };
}
