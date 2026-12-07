/**
 * A test-only verifier of the signing extension: the spec's "Verifying" steps 1 to 3 against a
 * JWKS the test holds (step 4, refusing a lower `seq`, needs a history the tests keep themselves).
 * It rebuilds the signed payload on its own, from the spec, rather than with the signer's code, so
 * a payload the signer builds wrongly fails here as it would in another implementation.
 */
import { createPublicKey, verify } from 'node:crypto';
import { canonicalJson } from '~/server/registry-adapter/jcs';
import type { Entity } from '~/server/registry-adapter/protocol';
import { urnNamespace } from '~/server/registry-adapter/urn';

export type Verification =
  | { ok: true; iss: string; kid: string; seq: string }
  | { ok: false; reason: string };

/**
 * `trust` decides whether `iss` may sign for the URN's namespace; by default a domain namespace is
 * trusted for its own domain only.
 */
export function verifyEntity(
  entity: Entity,
  jwks: { keys: ReadonlyArray<Record<string, unknown>> },
  trust: (iss: string, namespace: string) => boolean = (iss, ns) =>
    iss.toLowerCase() === ns.toLowerCase()
): Verification {
  const signing = (entity.meta as { signing?: { seq?: unknown; jws?: unknown } } | undefined)
    ?.signing;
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
  if (alg !== 'EdDSA') return { ok: false, reason: 'alg is not EdDSA' };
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
    const payload = canonicalJson({
      urn: entity.urn,
      schemas: entity.schemas,
      rev: entity.rev,
      body: entity.body,
      seq,
    });
    const input = `${parts[0]}.${Buffer.from(payload).toString('base64url')}`;
    ok = verify(null, Buffer.from(input, 'ascii'), publicKey, Buffer.from(parts[2], 'base64url'));
  } catch {
    return { ok: false, reason: 'cannot verify' };
  }
  return ok ? { ok: true, iss, kid, seq } : { ok: false, reason: 'bad signature' };
}
