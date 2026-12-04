import {
  CompactSign,
  createLocalJWKSet,
  errors as joseErrors,
  exportJWK,
  generateKeyPair,
} from 'jose';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  type FpEraseVerifyDeps,
  verifyFpAuthorErase,
} from '~/server/services/feature-pages/author-erase';

// The verifier against real Ed25519 signatures over a local key set; only the clock is fixed.
const NOW = Date.parse('2026-12-04T12:00:00Z');
const KID = 'pd-origin-1';

let ed: Awaited<ReturnType<typeof generateKeyPair>>;
let es: Awaited<ReturnType<typeof generateKeyPair>>;
let deps: FpEraseVerifyDeps;
beforeAll(async () => {
  ed = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
  es = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(ed.publicKey)), kid: KID, alg: 'EdDSA' };
  deps = { getKey: createLocalJWKSet({ keys: [jwk] }), kids: [KID], now: () => NOW };
});

const payload = (over: Record<string, unknown> = {}) => ({
  kind: 'fp-author-erase',
  userId: 42,
  at: new Date(NOW).toISOString(),
  ...over,
});
const sign = (
  body: unknown,
  {
    iss = 'data.civitai.com',
    kid = KID,
    alg = 'EdDSA',
  }: { iss?: string; kid?: string; alg?: string } = {}
) =>
  new CompactSign(new TextEncoder().encode(JSON.stringify(body)))
    .setProtectedHeader({ alg, iss, kid } as never)
    .sign(alg === 'EdDSA' ? ed.privateKey : es.privateKey);

const refusal = (jws: string, d: FpEraseVerifyDeps = deps) =>
  verifyFpAuthorErase(jws, d).then(
    () => 'accepted',
    (e) => e.code as string
  );

describe('verifyFpAuthorErase', () => {
  it('accepts an erasure the platform signed', async () => {
    await expect(verifyFpAuthorErase(await sign(payload()), deps)).resolves.toEqual({
      userId: 42,
      signedAt: new Date(NOW),
      kid: KID,
    });
  });

  it('refuses a token signed with another algorithm', async () => {
    expect(await refusal(await sign(payload(), { alg: 'ES256' }))).toBe('malformed');
  });

  it('refuses another issuer', async () => {
    expect(await refusal(await sign(payload(), { iss: 'evil.example' }))).toBe('untrusted_issuer');
  });

  it('refuses a key id not pinned, before fetching any key', async () => {
    const getKey = vi.fn(deps.getKey);
    expect(await refusal(await sign(payload(), { kid: 'other' }), { ...deps, getKey })).toBe(
      'unknown_kid'
    );
    expect(getKey).not.toHaveBeenCalled();
  });

  it('refuses a pinned key id the key set does not hold', async () => {
    expect(
      await refusal(await sign(payload(), { kid: 'pinned-gone' }), {
        ...deps,
        kids: [KID, 'pinned-gone'],
      })
    ).toBe('unknown_kid');
  });

  it('refuses a tampered payload', async () => {
    const [h, , s] = (await sign(payload())).split('.');
    const forged = Buffer.from(JSON.stringify(payload({ userId: 43 }))).toString('base64url');
    expect(await refusal(`${h}.${forged}.${s}`)).toBe('bad_signature');
  });

  it('refuses another kind the same key signs', async () => {
    expect(await refusal(await sign(payload({ kind: 'fp-author-restore' })))).toBe('wrong_kind');
  });

  it('refuses a userId that is not a positive integer', async () => {
    expect(await refusal(await sign(payload({ userId: 4.5 })))).toBe('malformed');
    expect(await refusal(await sign(payload({ userId: '42' })))).toBe('malformed');
  });

  it('refuses a signature older or newer than ten minutes', async () => {
    expect(
      await refusal(await sign(payload({ at: new Date(NOW - 11 * 60_000).toISOString() })))
    ).toBe('stale');
    expect(
      await refusal(await sign(payload({ at: new Date(NOW + 11 * 60_000).toISOString() })))
    ).toBe('stale');
    expect(
      await refusal(await sign(payload({ at: new Date(NOW - 9 * 60_000).toISOString() })))
    ).toBe('accepted');
  });

  it('answers keys_unavailable when the key set cannot be fetched', async () => {
    const jws = await sign(payload());
    const timeout = async () => {
      throw new joseErrors.JWKSTimeout();
    };
    const network = async () => {
      throw new TypeError('fetch failed');
    };
    expect(await refusal(jws, { ...deps, getKey: timeout })).toBe('keys_unavailable');
    expect(await refusal(jws, { ...deps, getKey: network })).toBe('keys_unavailable');
  });

  it('refuses everything while no key id is pinned', async () => {
    expect(await refusal(await sign(payload()), { ...deps, kids: [] })).toBe('not_configured');
  });

  it('refuses a body that is not a JWS', async () => {
    expect(await refusal('not-a-jws')).toBe('malformed');
  });
});
