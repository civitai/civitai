import { createPublicKey, verify as verifySignature } from 'node:crypto';
import { sortedKeyJson } from '~/server/registry-adapter/release';
import { outboundFetch } from '~/server/utils/fetch-timeout';

/**
 * The origin-signature check on records the recipe runner reads from the registry relay, as the
 * registry's `spec/extensions/signing.md` defines it. Ported from portable-data `lib/origin-sig.ts`
 * (`verifyOrigin`, `JwksFetcher`, `SeqGuard`); civitai-registry-dotnet `SignatureVerifier.cs` holds the
 * same rules.
 *
 * `meta.signing = { seq, jws }`: a compact JWS with a detached payload (RFC 7515 appendix F), header
 * `{ alg: "EdDSA", iss, kid }`, over the canonical JSON of `{ urn, schemas, rev, body, seq }`. The key is
 * the `kid` in `https://{iss}/.well-known/jwks.json`. A record passes only when `iss` is the one issuer
 * the runner trusts, the key is in that issuer's set, the signature holds over the record as served,
 * and its `seq` is neither lower than one already accepted for the URN, nor equal to it with a
 * different rev.
 *
 * The key fetcher is hand-rolled rather than jose's `createRemoteJWKSet`, which cannot tell the two
 * misses apart: a kid still missing from a set fetched after it was first asked for is refused, and a
 * kid the set to hand may predate (a key rotated in, not yet refetched) is pending.
 */

export const RECIPE_RUNS_ISSUER = 'data.civitai.com';

export type OriginCode =
  | 'unsigned'
  | 'malformed'
  | 'bad_alg'
  | 'untrusted_issuer'
  | 'keys_unavailable'
  | 'kid_pending'
  | 'unknown_kid'
  | 'bad_signature'
  | 'stale_seq';
export type OriginResult = { ok: true; seq: string } | { ok: false; code: OriginCode };

/** A record as the relay serves it: what is signed, plus `meta`. */
export interface RelayEntity {
  urn: string;
  schemas: unknown;
  rev: unknown;
  body: Record<string, unknown>;
  meta?: { signing?: unknown };
}

interface Jwk {
  kty?: string;
  crv?: string;
  kid?: string;
  x?: string;
  use?: string;
}

/**
 * Thrown by `KeySet.keyFor` when the issuer's set is to hand but cannot yet say whether it has the kid
 * (a key rotated in since it was fetched): that record is pending, and the rest of the read stands.
 */
export class KidPendingError extends Error {
  override name = 'KidPendingError';
}
/** By name, not `instanceof`, so a key set built from another copy of this module still counts. */
const isKidPending = (error: unknown) => error instanceof Error && error.name === 'KidPendingError';

export interface KeySet {
  /**
   * The issuer's Ed25519 signing key named `kid`, or undefined when a set fetched since the kid was
   * first asked for lacks it. Throws `KidPendingError` when the set to hand may predate the kid, and
   * any other error when no set can be had (the read is then incomplete).
   */
  keyFor(iss: string, kid: string): Promise<Jwk | undefined>;
}

const JWKS_TIMEOUT_MS = 3_000;
/** At most one refetch per issuer in this window for a kid the cached set lacks (key rotation). */
const UNKNOWN_KID_REFETCH_MS = 5 * 60_000;
/** A cached set older than this is refreshed in the background, so a removed kid stops verifying. */
const KEY_SET_MAX_AGE_MS = 60 * 60_000;
/** After a failed fetch, fail closed (nothing cached) or skip the refresh for this long. */
const FAILED_FETCH_BACKOFF_MS = 60_000;

const isSigningKey = (k: Jwk, kid: string) =>
  k.kty === 'OKP' &&
  k.crv === 'Ed25519' &&
  k.kid === kid &&
  typeof k.x === 'string' &&
  (k.use === undefined || k.use === 'sig');

/**
 * Each issuer's key set, cached for the process. Fetches are single-flight per issuer and time out
 * after `JWKS_TIMEOUT_MS`. The refetch budget is per issuer, not per kid: at most one refetch per
 * `UNKNOWN_KID_REFETCH_MS` for unknown kids, and at most one unconfirmed kid per issuer at a time
 * (`waiting`), so a relay writer minting fresh kids can neither force fetches nor fill `firstAsked`.
 */
export class JwksFetcher implements KeySet {
  private readonly cache = new Map<string, Jwk[]>();
  private readonly inflight = new Map<string, Promise<Jwk[]>>();
  private readonly lastFetch = new Map<string, { at: number; ok: boolean }>();
  /**
   * Fetches are numbered as they start. Per `iss kid` the cached set lacked: the number of the last
   * fetch started before it was first asked for (bounded like `SeqGuard`). Per issuer: the newest
   * fetch that succeeded. A kid is unknown once a fetch started after it was asked for has succeeded.
   */
  private started = 0;
  private readonly firstAsked = new Map<string, number>();
  private readonly okFetch = new Map<string, number>();
  private readonly okAt = new Map<string, number>();
  /** Per issuer, the one kid waiting on a fetch to confirm it, until one does or a refetch is due. */
  private readonly waiting = new Map<string, string>();

  constructor(private readonly now: () => number = Date.now) {}

  private fetchKeys(iss: string): Promise<Jwk[]> {
    const pending = this.inflight.get(iss);
    if (pending) return pending;
    const gen = ++this.started;
    const run = (async () => {
      const url = `https://${iss}/.well-known/jwks.json`;
      try {
        const res = await outboundFetch(url, { timeoutMs: JWKS_TIMEOUT_MS });
        if (!res.ok) throw new Error(`jwks HTTP ${res.status}`);
        const json = (await res.json()) as { keys?: unknown };
        if (!Array.isArray(json?.keys)) throw new Error('not a JWKS');
        const keys = json.keys as Jwk[];
        this.cache.set(iss, keys);
        this.lastFetch.set(iss, { at: this.now(), ok: true });
        this.okAt.set(iss, this.now());
        this.okFetch.set(iss, Math.max(this.okFetch.get(iss) ?? 0, gen));
        return keys;
      } catch (error) {
        this.lastFetch.set(iss, { at: this.now(), ok: false });
        throw error;
      } finally {
        this.inflight.delete(iss);
      }
    })();
    this.inflight.set(iss, run);
    return run;
  }

  /** Starts a background refresh of a set older than `KEY_SET_MAX_AGE_MS`, unless backing off. */
  private refreshIfStale(iss: string) {
    const last = this.lastFetch.get(iss);
    const age = this.now() - (this.okAt.get(iss) ?? this.now());
    const backingOff = last && !last.ok && this.now() - last.at < FAILED_FETCH_BACKOFF_MS;
    if (age >= KEY_SET_MAX_AGE_MS && !backingOff) void this.fetchKeys(iss).catch(() => undefined);
  }

  /** Whether a set fetched since `iss kid` was first asked for has come back. */
  private confirmed(iss: string, kid: string) {
    const asked = this.firstAsked.get(`${iss} ${kid}`);
    return asked !== undefined && (this.okFetch.get(iss) ?? 0) > asked;
  }

  async keyFor(iss: string, kid: string) {
    const cached = this.cache.get(iss);
    const hit = cached?.find((k) => isSigningKey(k, kid));
    const last = this.lastFetch.get(iss);
    if (hit) {
      // A failed refresh keeps the stale set (fetchKeys only replaces the cache on success).
      this.refreshIfStale(iss);
      return hit;
    }
    // A kid the key set lacks is unknown only once a set fetched since it was first asked for lacks
    // it too. Until then (inside the refetch window, a failed refetch, or a fetch already in flight
    // before the ask) it may be a key rotated in since, so it is pending rather than refused.
    const refetchDue = !cached || !last || this.now() - last.at >= UNKNOWN_KID_REFETCH_MS;
    const askedKey = `${iss} ${kid}`;
    if (!this.firstAsked.has(askedKey)) {
      // One unconfirmed kid per issuer: another waits until a fetch confirms that one, or a refetch
      // is due anyway. A real rotated-in kid is still accepted from any later set that has it.
      const held = this.waiting.get(iss);
      if (cached && held && held !== kid && !this.confirmed(iss, held) && !refetchDue) {
        throw new KidPendingError('another kid is waiting on the refetch');
      }
      this.firstAsked.set(askedKey, this.started);
      this.waiting.set(iss, kid);
      if (this.firstAsked.size > 1_000) {
        this.firstAsked.delete(this.firstAsked.keys().next().value as string);
      }
    }
    if (cached && this.confirmed(iss, kid)) {
      // Confirmed unknown against a set that may itself be stale: the hourly refresh still runs,
      // so a kid a lagging JWKS left out is accepted once a later set has it (the hit above).
      this.refreshIfStale(iss);
      return undefined;
    }
    if (!refetchDue) throw new KidPendingError('jwks not refetched for an unknown kid yet');
    if (!cached && last && !last.ok && this.now() - last.at < FAILED_FETCH_BACKOFF_MS) {
      throw new Error('jwks unavailable (backing off)');
    }
    let keys: Jwk[];
    try {
      keys = await this.fetchKeys(iss);
    } catch (error) {
      // With a set to hand, a failed refetch only leaves this kid undecided.
      if (this.cache.has(iss)) throw new KidPendingError('jwks refetch failed');
      throw error;
    }
    const found = keys.find((k) => isSigningKey(k, kid));
    if (found || this.confirmed(iss, kid)) return found;
    throw new KidPendingError('jwks fetch predates the unknown kid');
  }
}

/** A `seq` is a non-negative decimal integer; `verifyOrigin` refuses any other as `malformed`. */
export const SEQ_PATTERN = /^\d{1,40}$/;

/**
 * Per URN, the highest `seq` accepted; a lower one is refused, and an equal one only for the same
 * `rev` (two versions never share a seq). Seqs compare as integers, not strings, so `9` < `10` whatever
 * their width. It lives in process memory only, so a restart forgets it: persisting it is a go-live
 * gate before the runner's flag turns on (the recipe runner design's go-live gates).
 */
export class SeqGuard {
  private readonly top = new Map<string, { seq: bigint; rev: string }>();
  constructor(private readonly maxUrns = 50_000) {}

  accept(urn: string, seqText: string, rev: string) {
    if (!SEQ_PATTERN.test(seqText)) return false;
    const seq = BigInt(seqText);
    const t = this.top.get(urn);
    if (t && seq < t.seq) return false;
    if (t && seq === t.seq && rev !== t.rev) return false;
    if (!t || seq > t.seq) {
      this.top.delete(urn);
      this.top.set(urn, { seq, rev });
      // Oldest first out, so the map stays bounded in a long-lived process.
      if (this.top.size > this.maxUrns) this.top.delete(this.top.keys().next().value as string);
    }
    return true;
  }
}

const fromB64u = (s: string) => Buffer.from(s, 'base64url');
const toB64u = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

/** The bytes signing.md signs for an entity: canonical JSON, keys in UTF-16 order. */
export const entityPayload = (e: RelayEntity, seq: string) =>
  sortedKeyJson({ urn: e.urn, schemas: e.schemas, rev: e.rev, body: e.body, seq });

export async function verifyOrigin(
  entity: RelayEntity,
  keys: KeySet,
  seqs?: SeqGuard,
  issuer = RECIPE_RUNS_ISSUER
): Promise<OriginResult> {
  const fail = (code: OriginCode): OriginResult => ({ ok: false, code });
  const signing = entity.meta?.signing as { seq?: unknown; jws?: unknown } | undefined;
  if (signing === undefined || signing === null) return fail('unsigned');
  if (typeof signing.seq !== 'string' || typeof signing.jws !== 'string') return fail('malformed');
  if (!SEQ_PATTERN.test(signing.seq)) return fail('malformed');
  const parts = signing.jws.split('.');
  if (parts.length !== 3 || parts[1] !== '') return fail('malformed');
  let header: { alg?: unknown; iss?: unknown; kid?: unknown };
  try {
    header = JSON.parse(fromB64u(parts[0]).toString('utf8'));
  } catch {
    return fail('malformed');
  }
  if (header?.alg !== 'EdDSA') return fail('bad_alg');
  if (typeof header.iss !== 'string' || typeof header.kid !== 'string') return fail('malformed');
  // The runner reads one namespace and trusts one issuer for it: no configured extra trust.
  if (header.iss !== issuer || namespaceOf(entity.urn) !== issuer) return fail('untrusted_issuer');
  let jwk: Jwk | undefined;
  try {
    jwk = await keys.keyFor(header.iss, header.kid);
  } catch (error) {
    return fail(isKidPending(error) ? 'kid_pending' : 'keys_unavailable');
  }
  if (!jwk?.x) return fail('unknown_kid');
  let ok = false;
  try {
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: jwk.x }, format: 'jwk' });
    const signed = Buffer.from(`${parts[0]}.${toB64u(entityPayload(entity, signing.seq))}`, 'utf8');
    ok = verifySignature(null, signed, key, fromB64u(parts[2]));
  } catch {
    ok = false;
  }
  if (!ok) return fail('bad_signature');
  if (seqs && !seqs.accept(entity.urn, signing.seq, JSON.stringify(entity.rev)))
    return fail('stale_seq');
  return { ok: true, seq: signing.seq };
}

/** `urn:{namespace}:…`, as the registry SDK's `namespaceOf`. */
function namespaceOf(urn: string) {
  const parts = urn.split(':');
  return parts[1] === 'schema' ? parts[2] : parts[1];
}
