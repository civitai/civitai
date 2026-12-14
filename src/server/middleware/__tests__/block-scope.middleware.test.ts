import { describe, expect, it, vi } from 'vitest';
// Imported in setup-order so the test RSA env keys are in place before
// block-token.service evaluates (same posture as block-token.service.test.ts).
import '~/__tests__/setup';
import { SignJWT } from 'jose';
import {
  enforceContextBinding,
  parseSubjectUserId,
  verifyBlockToken,
  type BlockTokenClaims,
} from '../block-scope.middleware';
import type { NextApiRequest } from 'next';

function fakeReq(query: Record<string, string>): NextApiRequest {
  return { query } as unknown as NextApiRequest;
}

function fakeClaims(over: Partial<BlockTokenClaims>): BlockTokenClaims {
  return {
    iss: 'civitai',
    aud: 'civitai-app-block',
    sub: 'user:42',
    iat: 0,
    exp: 0,
    jti: 'jti',
    blockId: 'blk',
    appId: 'app',
    appBlockId: 'apb_test',
    blockInstanceId: 'bki_test',
    ctx: { modelId: 12345 },
    scopes: [],
    ...over,
  };
}

describe('parseSubjectUserId', () => {
  it('returns null for anon', () => {
    expect(parseSubjectUserId('anon')).toBeNull();
  });
  it('parses user:<id>', () => {
    expect(parseSubjectUserId('user:42')).toBe(42);
  });
  it('throws on malformed sub', () => {
    expect(() => parseSubjectUserId('42')).toThrow();
    expect(() => parseSubjectUserId('user:abc')).toThrow();
    expect(() => parseSubjectUserId('user:-1')).toThrow();
    // Number.parseInt would silently accept '123foo' as 123; the strict regex
    // catches that. This test is the regression guard for I3 from the audit.
    expect(() => parseSubjectUserId('user:123foo')).toThrow();
    expect(() => parseSubjectUserId('user:0')).toThrow();
    expect(() => parseSubjectUserId('user:01')).toThrow(); // leading zero
  });
});

describe('enforceContextBinding', () => {
  it('models:read:self requires matching modelId in query', () => {
    const claims = fakeClaims({ scopes: ['models:read:self'], ctx: { modelId: 12345 } });
    expect(() =>
      enforceContextBinding(claims, fakeReq({ id: '12345' }), 'models:read:self')
    ).not.toThrow();
    expect(() =>
      enforceContextBinding(claims, fakeReq({ id: '99999' }), 'models:read:self')
    ).toThrow();
  });

  it('ai:write:budgeted requires positive buzzBudget', () => {
    const noBudget = fakeClaims({ scopes: ['ai:write:budgeted'] });
    expect(() => enforceContextBinding(noBudget, fakeReq({}), 'ai:write:budgeted')).toThrow();
    const zero = fakeClaims({ scopes: ['ai:write:budgeted'], buzzBudget: 0 });
    expect(() => enforceContextBinding(zero, fakeReq({}), 'ai:write:budgeted')).toThrow();
    const ok = fakeClaims({ scopes: ['ai:write:budgeted'], buzzBudget: 100 });
    expect(() => enforceContextBinding(ok, fakeReq({}), 'ai:write:budgeted')).not.toThrow();
  });

  it('buzz:read:self / social:tip:self block anon subjects', () => {
    const anon = fakeClaims({ sub: 'anon', scopes: ['buzz:read:self'] });
    expect(() => enforceContextBinding(anon, fakeReq({}), 'buzz:read:self')).toThrow();
    const tipAnon = fakeClaims({ sub: 'anon', scopes: ['social:tip:self'] });
    expect(() => enforceContextBinding(tipAnon, fakeReq({}), 'social:tip:self')).toThrow();
  });

  it('apps:storage:* block anon subjects (fix 3 / L-M6 no-fail-open)', () => {
    // Adding apps:storage:{read,write} to BLOCK_SCOPE_TO_OAUTH_BIT requires a
    // matching enforceContextBinding case, else the unknown-scope reject is
    // bypassed and the scope is accepted with no binding (fail-open).
    const anonRead = fakeClaims({ sub: 'anon', scopes: ['apps:storage:read'] });
    expect(() => enforceContextBinding(anonRead, fakeReq({}), 'apps:storage:read')).toThrow();
    const anonWrite = fakeClaims({ sub: 'anon', scopes: ['apps:storage:write'] });
    expect(() => enforceContextBinding(anonWrite, fakeReq({}), 'apps:storage:write')).toThrow();
    const authed = fakeClaims({ sub: 'user:42', scopes: ['apps:storage:write'] });
    expect(() => enforceContextBinding(authed, fakeReq({}), 'apps:storage:write')).not.toThrow();
  });

  it('rejects the removed decorative scopes (no longer known → deny-by-default)', () => {
    // media:read:owned / block:settings:read / block:settings:write were removed
    // from the known vocabulary (decorative — no runtime capability checked them).
    // A token still carrying one is now an UNKNOWN scope → denied at the runtime
    // gate before any binding case runs, EVEN for an authenticated subject with a
    // matching blockInstanceId (which used to satisfy the old block:settings case).
    for (const removed of ['media:read:owned', 'block:settings:read', 'block:settings:write']) {
      const claims = fakeClaims({
        sub: 'user:42',
        scopes: [removed],
        blockInstanceId: 'bki_A',
      });
      expect(() =>
        enforceContextBinding(claims, fakeReq({ blockInstanceId: 'bki_A' }), removed)
      ).toThrow();
    }
  });

  it('rejects unknown scopes outright (deny-by-default at runtime)', () => {
    // Audit C2: middleware default case was "accept" for unknown scopes.
    // Flipped to deny so a malicious-but-approved manifest with a typo'd or
    // future scope can't carry it past the runtime gate.
    const claims = fakeClaims({ scopes: ['weird:scope:value'] });
    expect(() => enforceContextBinding(claims, fakeReq({}), 'weird:scope:value')).toThrow();
    const claimsAdminish = fakeClaims({ scopes: ['admin:write:all'] });
    expect(() => enforceContextBinding(claimsAdminish, fakeReq({}), 'admin:write:all')).toThrow();
  });

  it('rejects array-form query params on context-bound scopes', () => {
    // ?id=12345&id=99999 — readBoundQueryString rejects array form so the
    // wrapped handler can't process a different value than the bound one.
    const claims = fakeClaims({ scopes: ['models:read:self'], ctx: { modelId: 12345 } });
    expect(() =>
      enforceContextBinding(
        claims,
        fakeReq({ id: ['12345', '99999'] as unknown as string }),
        'models:read:self'
      )
    ).toThrow();
  });

  it('rejects the retired catalog:read scope (no longer a known scope)', () => {
    // catalog:read was added in #2671 and retired the next day: the block
    // catalog endpoints now accept ANY valid token (no requiredScope) — see
    // block-scope.anytoken-mode.test.ts. A token still carrying the dead scope
    // is now an UNKNOWN scope → deny-by-default at runtime.
    const authed = fakeClaims({ scopes: ['catalog:read'] });
    expect(() => enforceContextBinding(authed, fakeReq({}), 'catalog:read')).toThrow();
  });
});

describe('isBlockJwt header decode (audit H-1.5 / strict)', () => {
  it('rejects opaque API keys that happen to contain two dots', async () => {
    // Three-dot strings with bogus headers — e.g. legacy API key formats —
    // must NOT trigger block-JWT verification. The middleware exports the
    // private isBlockJwt indirectly via withBlockScope routing; assert
    // shape by feeding `withBlockScope` a non-JWT bearer and confirming
    // it falls through to the wrapped handler (no 401 with "invalid block token").
    // We don't have direct access to isBlockJwt — but we can assert the
    // observable: a non-JWT bearer reaches the wrapped handler.
    const { withBlockScope } = await import('../block-scope.middleware');
    const wrappedHandler = vi.fn(
      async (_req: unknown, res: { _status: number; status: (n: number) => unknown }) => {
        res._status = 200;
        res.status(200);
      }
    );
    const route = withBlockScope(wrappedHandler as never, {
      endpoint: 'models',
      requiredScope: 'models:read:self',
    });
    const fakeReqWithApiKey = {
      method: 'GET',
      headers: { authorization: 'Bearer foo.bar.notarealjwt' },
      query: {},
      socket: { remoteAddress: '127.0.0.1' },
    };
    const res = {
      _status: 0,
      setHeader: () => res,
      status: (n: number) => {
        (res as { _status: number })._status = n;
        return res;
      },
      json: () => res,
      end: () => res,
    } as unknown as { _status: number };
    await route(fakeReqWithApiKey as never, res as never);
    // The bearer is shape-3-segments but header decodes to something with
    // no alg=RS256 → isBlockJwt returns false → middleware falls through
    // → wrapped handler runs and sets 200.
    expect((res as { _status: number })._status).toBe(200);
    expect(wrappedHandler).toHaveBeenCalled();
  });
});

describe('verifyBlockToken fail-closed shapes (L-VERIFY / L-M6)', () => {
  async function importPrivateKey() {
    const { importPKCS8 } = await import('jose');
    const { env } = await import('~/env/server');
    return importPKCS8(env.BLOCK_TOKEN_PRIVATE_KEY as string, 'RS256');
  }

  const baseClaims = {
    blockId: 'b',
    appId: 'a',
    appBlockId: 'apb_a',
    blockInstanceId: 'bki_a',
    scopes: ['models:read:self'],
    ctx: { modelId: 1 },
  };

  it('accepts a token minted by BlockTokenService (carries kid + typ:JWT)', async () => {
    const { BlockTokenService } = await import('~/server/services/block-token.service');
    const r = await BlockTokenService.sign({ userId: 1, ...baseClaims });
    const claims = await verifyBlockToken(r.token);
    expect(claims).not.toBeNull();
    expect(claims?.blockInstanceId).toBe('bki_a');
  });

  it('🔴 a real mint carries viewerBrowsingLevel through verify, and omits it when not given', async () => {
    const { BlockTokenService } = await import('~/server/services/block-token.service');
    const withLevel = await BlockTokenService.sign({
      userId: 1,
      ...baseClaims,
      domain: 'red',
      maxBrowsingLevel: 31,
      viewerBrowsingLevel: 3,
    });
    expect((await verifyBlockToken(withLevel.token))?.viewerBrowsingLevel).toBe(3);
    const without = await BlockTokenService.sign({ userId: 1, ...baseClaims });
    expect(await verifyBlockToken(without.token)).not.toHaveProperty('viewerBrowsingLevel');
  });

  it('a real mint carries runningVersionSha (a sha, or null) through verify, and omits it when not given', async () => {
    const { BlockTokenService } = await import('~/server/services/block-token.service');
    for (const runningVersionSha of ['abc123', null]) {
      const r = await BlockTokenService.sign({ userId: 1, ...baseClaims, runningVersionSha });
      expect((await verifyBlockToken(r.token))?.runningVersionSha).toBe(runningVersionSha);
    }
    const without = await BlockTokenService.sign({ userId: 1, ...baseClaims });
    expect(await verifyBlockToken(without.token)).not.toHaveProperty('runningVersionSha');
  });

  it('rejects a token whose runningVersionSha is neither a string nor null', async () => {
    for (const runningVersionSha of [1, true, ['abc']]) {
      expect(await verifyBlockToken(await signRaw({ runningVersionSha }))).toBeNull();
    }
  });

  it('a real mint carries the page load id through verify, and a malformed one is refused', async () => {
    const { BlockTokenService } = await import('~/server/services/block-token.service');
    const mountId = '0b6f3c2e-8d1a-4f7b-9c3e-2a5d6e7f8091';
    const r = await BlockTokenService.sign({ userId: 1, ...baseClaims, mountId });
    expect((await verifyBlockToken(r.token))?.mountId).toBe(mountId);
    for (const bad of [1, '', 'not-a-uuid', 'jti_other']) {
      expect(await verifyBlockToken(await signRaw({ mountId: bad }))).toBeNull();
    }
  });

  it('rejects a validly-signed token that omits kid (no fan-out to all keys)', async () => {
    // Same RSA key the service signs with, but the header carries no kid.
    // The previous code fell open and tried every configured key; the fix
    // fails closed (a kid-less token is not one we mint — the signer has
    // stamped kid since the first App Blocks commit).
    const key = await importPrivateKey();
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({ ...baseClaims, sub: 'user:1' })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT' }) // NO kid
      .setIssuer('civitai')
      .setAudience('civitai-app-block')
      .setSubject('user:1')
      .setIssuedAt(now)
      .setExpirationTime(now + 600)
      .sign(key);
    expect(await verifyBlockToken(token)).toBeNull();
  });

  it('rejects a validly-signed token whose kid is unknown', async () => {
    const key = await importPrivateKey();
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({ ...baseClaims, sub: 'user:1' })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid: 'kid-that-is-not-configured' })
      .setIssuer('civitai')
      .setAudience('civitai-app-block')
      .setSubject('user:1')
      .setIssuedAt(now)
      .setExpirationTime(now + 600)
      .sign(key);
    expect(await verifyBlockToken(token)).toBeNull();
  });

  // --- Phase 3 maturity claim (catalog/generation clamp) shape guard ---

  async function configuredKid(): Promise<string> {
    // Derive the kid from a real service-minted token so it always matches the
    // verifier's key map (mirrors the accepted-token test's signing path).
    const { decodeProtectedHeader } = await import('jose');
    const { BlockTokenService } = await import('~/server/services/block-token.service');
    const r = await BlockTokenService.sign({ userId: 1, ...baseClaims });
    const kid = decodeProtectedHeader(r.token).kid;
    if (typeof kid !== 'string') throw new Error('no configured kid in test env');
    return kid;
  }

  async function signRaw(extra: Record<string, unknown>): Promise<string> {
    const key = await importPrivateKey();
    const kid = await configuredKid();
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ ...baseClaims, sub: 'user:1', ...extra })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid })
      .setIssuer('civitai')
      .setAudience('civitai-app-block')
      .setSubject('user:1')
      .setJti('test-jti')
      .setIssuedAt(typeof extra.iat === 'number' ? extra.iat : now)
      .setNotBefore(typeof extra.iat === 'number' ? extra.iat : now)
      .setExpirationTime(now + 600)
      .sign(key);
  }

  it('accepts + round-trips a finite numeric maxBrowsingLevel claim', async () => {
    const claims = await verifyBlockToken(await signRaw({ maxBrowsingLevel: 3, domain: 'blue' }));
    expect(claims).not.toBeNull();
    expect(claims?.maxBrowsingLevel).toBe(3);
    expect(claims?.domain).toBe('blue');
  });

  it('accepts a token with NO maturity claim (legacy / pre-#2670) — clamp fails closed downstream', async () => {
    const claims = await verifyBlockToken(await signRaw({}));
    expect(claims).not.toBeNull();
    expect(claims?.maxBrowsingLevel).toBeUndefined();
  });

  it('rejects a token with a non-finite maxBrowsingLevel (NaN/Infinity serialize to null → not a number)', async () => {
    // JSON has no NaN/Infinity; jose serializes them to null. A null
    // maxBrowsingLevel is present-but-non-numeric → the verify guard fails closed.
    expect(await verifyBlockToken(await signRaw({ maxBrowsingLevel: NaN }))).toBeNull();
    expect(await verifyBlockToken(await signRaw({ maxBrowsingLevel: Infinity }))).toBeNull();
  });

  it('accepts a non-negative integer viewerBrowsingLevel, and rejects anything else', async () => {
    expect(
      (await verifyBlockToken(await signRaw({ viewerBrowsingLevel: 3 })))?.viewerBrowsingLevel
    ).toBe(3);
    for (const viewerBrowsingLevel of [-1, 1.5, '3', NaN, null]) {
      expect(await verifyBlockToken(await signRaw({ viewerBrowsingLevel }))).toBeNull();
    }
  });

  it('rejects a token with a non-numeric maxBrowsingLevel', async () => {
    expect(await verifyBlockToken(await signRaw({ maxBrowsingLevel: '3' }))).toBeNull();
  });

  it('rejects a negative or fractional maxBrowsingLevel (-1 would read as every level)', async () => {
    for (const maxBrowsingLevel of [-1, 1.5]) {
      expect(await verifyBlockToken(await signRaw({ maxBrowsingLevel }))).toBeNull();
    }
    expect((await verifyBlockToken(await signRaw({ maxBrowsingLevel: 0 })))?.maxBrowsingLevel).toBe(
      0
    );
  });

  it('rejects a token with a non-string domain', async () => {
    expect(await verifyBlockToken(await signRaw({ domain: 123 }))).toBeNull();
  });

  it('accepts + round-trips a boolean reviewRunForReal claim (#2831); absent is fine', async () => {
    const withTrue = await verifyBlockToken(await signRaw({ reviewRunForReal: true, dev: true }));
    expect(withTrue).not.toBeNull();
    expect(withTrue?.reviewRunForReal).toBe(true);
    const absent = await verifyBlockToken(await signRaw({}));
    expect(absent).not.toBeNull();
    expect(absent?.reviewRunForReal).toBeUndefined();
  });

  it('rejects a token whose reviewRunForReal claim is non-boolean (forged)', async () => {
    // A forged run-for-real marker must be rejected outright so the runtime
    // aggregate-cap selector can trust the boolean.
    expect(await verifyBlockToken(await signRaw({ reviewRunForReal: 'true' }))).toBeNull();
    expect(await verifyBlockToken(await signRaw({ reviewRunForReal: 1 }))).toBeNull();
  });

  // ---- PRIVATE-RUN claim shape guard (the two money arms' only input) -------
  // Mirrors the reviewRunForReal rows above deliberately: both are signed
  // booleans that a runtime money decision keys on, so they get identical
  // treatment and a reader can see at a glance that neither is special.

  it('[INV] accepts + round-trips a boolean privateRun claim; absent is fine', async () => {
    // [INV] by measurement: an unknown claim already rode through the verifier
    // untouched at the base ref, so this passes there. The REGRESSION half of the
    // shape guard is the rejection test below, which is red at base.
    const withTrue = await verifyBlockToken(await signRaw({ privateRun: true }));
    expect(withTrue).not.toBeNull();
    expect(withTrue?.privateRun).toBe(true);
    const absent = await verifyBlockToken(await signRaw({}));
    expect(absent).not.toBeNull();
    // 🔴 ABSENT MUST BE `undefined`, NOT `false`. Both money arms test `=== true`,
    // so an absent claim fails toward CHARGING NORMALLY — which is the safe
    // direction here. A verifier that defaulted it to `false` would be equivalent
    // today but would make a future `!== false` reading silently wrong.
    expect(absent?.privateRun).toBeUndefined();
  });

  it('[REG] rejects a token whose privateRun claim is non-boolean (forged)', async () => {
    // 🔴 THIS IS WHY THE CLAIM IS TRUSTWORTHY AT ALL. A forged marker must be
    // rejected OUTRIGHT rather than coerced: a truthy string would otherwise void
    // a spend-attribution row and suppress a live author fee on an ordinary
    // third-party run, i.e. a block could switch its own fee off.
    expect(await verifyBlockToken(await signRaw({ privateRun: 'true' }))).toBeNull();
    expect(await verifyBlockToken(await signRaw({ privateRun: 1 }))).toBeNull();
    expect(await verifyBlockToken(await signRaw({ privateRun: {} }))).toBeNull();
  });

  it('[REG] REJECTS a token carrying BOTH privateRun and dev — the cap-skip pair', async () => {
    // 🔴 THE CONSUME-SIDE HALF OF A RULE THE SIGNER ALSO ENFORCES, and it is not
    // redundant: the signer throws at PRODUCE time, while the hazard is consumed by
    // `reserveBlockBuzzSpendForClaims`, which skips the platform reservation on
    // `claims.dev === true`. A `dev` token lives 4h, so a token minted before a
    // signer regression — or by any future second signer — would spend that window
    // uncapped per app with nothing in between. Same rationale the age cap below is
    // re-checked under.
    //
    // `signRaw` bypasses `BlockTokenService.sign` entirely, which is what makes this
    // a real test of the VERIFIER rather than a second test of the signer's throw.
    expect(await verifyBlockToken(await signRaw({ privateRun: true, dev: true }))).toBeNull();
  });

  it('[INV] each flag ALONE still verifies — the refusal is the PAIR', async () => {
    // The negative control. Without it, a mutant rejecting every `privateRun` token
    // (or every `dev` token) passes the test above while breaking both features.
    const pr = await verifyBlockToken(await signRaw({ privateRun: true }));
    expect(pr).not.toBeNull();
    expect(pr?.privateRun).toBe(true);
    const dev = await verifyBlockToken(await signRaw({ dev: true }));
    expect(dev).not.toBeNull();
    expect(dev?.dev).toBe(true);
  });

  it('[REG] refuses a runner token by default, and admits it only on opt-in', async () => {
    const token = await signRaw({
      mintOrigin: 'runner',
      runId: 'run_x',
      authorizationId: 'rra_x',
      runKey: 'run_x',
    });
    expect(await verifyBlockToken(token)).toBeNull();
    expect(await verifyBlockToken(token, { admitRunner: false })).toBeNull();
    const admitted = await verifyBlockToken(token, { admitRunner: true });
    expect(admitted).not.toBeNull();
    expect(admitted?.mintOrigin).toBe('runner');
  });

  it('[REG] a runner token needs its run claims, and each run claim needs the runner marker', async () => {
    const runner = {
      mintOrigin: 'runner',
      runId: 'run_x',
      authorizationId: 'rra_x',
      runKey: 'run_x',
    };
    for (const claim of ['runId', 'authorizationId', 'runKey'] as const) {
      for (const value of [undefined, '', 7]) {
        expect(
          await verifyBlockToken(await signRaw({ ...runner, [claim]: value }), {
            admitRunner: true,
          }),
          `${claim}=${JSON.stringify(value)}`
        ).toBeNull();
      }
      expect(
        await verifyBlockToken(await signRaw({ [claim]: runner[claim] }), { admitRunner: true }),
        `${claim} without the marker`
      ).toBeNull();
    }
  });

  it('[REG] a runner token is refused once older than the runner lifetime, whatever its exp', async () => {
    const now = Math.floor(Date.now() / 1000);
    // Either side of the 180s runner lifetime (civitai/civitai#10543).
    const old = await signRaw({
      mintOrigin: 'runner',
      runId: 'run_x',
      authorizationId: 'rra_x',
      runKey: 'run_x',
      iat: now - 240,
    });
    expect(await verifyBlockToken(old, { admitRunner: true })).toBeNull();
    const fresh = await signRaw({
      mintOrigin: 'runner',
      runId: 'run_x',
      authorizationId: 'rra_x',
      runKey: 'run_x',
      iat: now - 60,
    });
    expect(await verifyBlockToken(fresh, { admitRunner: true })).not.toBeNull();
  });

  it('[INV] an ordinary token verifies with or without the opt-in', async () => {
    const token = await signRaw({});
    expect(await verifyBlockToken(token)).not.toBeNull();
    expect(await verifyBlockToken(token, { admitRunner: true })).not.toBeNull();
  });

  it('[REG] refuses any other mintOrigin value, even on opt-in', async () => {
    for (const bogus of ['Runner', 'live', '', 1, true, null, {}]) {
      expect(
        await verifyBlockToken(await signRaw({ mintOrigin: bogus }), { admitRunner: true }),
        `mintOrigin=${JSON.stringify(bogus)}`
      ).toBeNull();
    }
  });

  it('[REG] refuses a runner token carrying dev, reviewRunForReal or privateRun', async () => {
    for (const extra of [
      { dev: true },
      { dev: false },
      { reviewRunForReal: true },
      { privateRun: true },
      { privateRun: false },
    ]) {
      expect(
        await verifyBlockToken(
          await signRaw({
            mintOrigin: 'runner',
            runId: 'run_x',
            authorizationId: 'rra_x',
            runKey: 'run_x',
            ...extra,
          }),
          {
            admitRunner: true,
          }
        ),
        JSON.stringify(extra)
      ).toBeNull();
    }
  });

  it('[REG] refuses an anonymous runner token', async () => {
    const sign = async (extra: Record<string, unknown>) => {
      const now = Math.floor(Date.now() / 1000);
      return new SignJWT({ ...baseClaims, ...extra })
        .setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid: await configuredKid() })
        .setIssuer('civitai')
        .setAudience('civitai-app-block')
        .setSubject('anon')
        .setJti('test-jti')
        .setIssuedAt(now)
        .setExpirationTime(now + 600)
        .sign(await importPrivateKey());
    };
    // Control: an anonymous token without the marker verifies, so the refusal below is the
    // runner rule and not the subject.
    expect(await verifyBlockToken(await sign({}), { admitRunner: true })).not.toBeNull();
    expect(
      await verifyBlockToken(
        await sign({
          mintOrigin: 'runner',
          runId: 'run_x',
          authorizationId: 'rra_x',
          runKey: 'run_x',
        }),
        {
          admitRunner: true,
        }
      )
    ).toBeNull();
  });

  // ---- DELEGATE tokens: an agent's token for one app under a user's delegated grant ----

  const delegate = { mintOrigin: 'delegate', delegateClientId: 'dcl_x' };

  it('[REG] refuses a delegate token by default, and admits it only on opt-in', async () => {
    const token = await signRaw(delegate);
    expect(await verifyBlockToken(token)).toBeNull();
    expect(await verifyBlockToken(token, { admitRunner: true })).toBeNull();
    const admitted = await verifyBlockToken(token, { admitDelegate: true });
    expect(admitted?.mintOrigin).toBe('delegate');
    expect(admitted?.delegateClientId).toBe('dcl_x');
  });

  it('[REG] a delegate token needs its client id, and the client id needs the delegate marker', async () => {
    for (const value of [undefined, '', 7]) {
      expect(
        await verifyBlockToken(await signRaw({ ...delegate, delegateClientId: value }), {
          admitDelegate: true,
        }),
        `delegateClientId=${JSON.stringify(value)}`
      ).toBeNull();
    }
    for (const marker of [undefined, 'runner']) {
      expect(
        await verifyBlockToken(
          await signRaw({
            mintOrigin: marker,
            delegateClientId: 'dcl_x',
            runId: 'run_x',
            authorizationId: 'rra_x',
            runKey: 'run_x',
          }),
          { admitDelegate: true, admitRunner: true }
        ),
        `client id under mintOrigin=${String(marker)}`
      ).toBeNull();
    }
  });

  it('[REG] refuses a delegate token carrying run, dev, reviewRunForReal or privateRun claims', async () => {
    for (const extra of [
      { runId: 'run_x' },
      { authorizationId: 'rra_x' },
      { runKey: 'run_x' },
      { dev: true },
      { dev: false },
      { reviewRunForReal: true },
      { privateRun: true },
    ]) {
      expect(
        await verifyBlockToken(await signRaw({ ...delegate, ...extra }), {
          admitDelegate: true,
          admitRunner: true,
        }),
        JSON.stringify(extra)
      ).toBeNull();
    }
  });

  it('[REG] a delegate token is refused once older than its 15-minute lifetime, whatever its exp', async () => {
    const now = Math.floor(Date.now() / 1000);
    const old = await signRaw({ ...delegate, iat: now - 20 * 60, exp: now + 600 });
    expect(await verifyBlockToken(old, { admitDelegate: true })).toBeNull();
    const fresh = await signRaw({ ...delegate, iat: now - 60 });
    expect(await verifyBlockToken(fresh, { admitDelegate: true })).not.toBeNull();
  });

  it('[INV] an ordinary token verifies with the delegate opt-in', async () => {
    expect(await verifyBlockToken(await signRaw({}), { admitDelegate: true })).not.toBeNull();
  });

  // ---- PRIVATE-RUN AUDIENCE claim shape guard -------------------------------
  //
  // ⚠️ THESE FOUR ROWS WERE ADDED BECAUSE A MUTANT SURVIVED. The initial sweep for the
  // private-run surface deleted the verifier's `isPrivateRunAudience` check and NOTHING
  // went red: the closed-set property was covered at the approval verdict but not at the
  // verifier that is supposed to guarantee it. A guard nothing watches is a guard that
  // will be deleted by the next person who finds it redundant — and this one is the
  // reason every downstream `=== 'editor'` test is a test over three known values.

  it('[REG] accepts + round-trips a valid audience, and only ALONGSIDE the marker', async () => {
    for (const audience of ['owner', 'editor', 'moderator'] as const) {
      const ok = await verifyBlockToken(
        await signRaw({ privateRun: true, privateRunAudience: audience })
      );
      expect(ok, `audience=${audience}`).not.toBeNull();
      expect(ok?.privateRunAudience).toBe(audience);
    }
    // Absent stays absent — not coerced to a default. Both readers test for a specific
    // value, so an invented default would make one of them silently wrong.
    const absent = await verifyBlockToken(await signRaw({ privateRun: true }));
    expect(absent).not.toBeNull();
    expect(absent?.privateRunAudience).toBeUndefined();
  });

  it('[REG] REJECTS an audience OUTSIDE the closed set — not merely a non-string', async () => {
    // 🔴 THE FAILURE DIRECTION IS WHY THIS IS A REJECTION RATHER THAN A COERCION. Two
    // consumers branch on this value: the approval verdict requires a RECOGNISED
    // audience to grant its status exemption, and `blockPerCallBudget` zeroes the
    // per-call ceiling when the audience `=== 'editor'`. An unrecognised STRING is not
    // `'editor'`, so it would sail past the read-only belt carrying owner/moderator
    // power on an app the platform has taken down. A `typeof === 'string'` guard would
    // accept every one of these.
    for (const bogus of ['Editor', 'OWNER', 'admin', '', 'moderator ', 'owner\n']) {
      expect(
        await verifyBlockToken(await signRaw({ privateRun: true, privateRunAudience: bogus })),
        `audience=${JSON.stringify(bogus)} must be refused`
      ).toBeNull();
    }
    // …and the non-string shapes too, including the prototype-chain keys that an `in`
    // test would have let through.
    for (const bogus of [1, true, {}, ['owner'], null, 'constructor', '__proto__']) {
      expect(
        await verifyBlockToken(await signRaw({ privateRun: true, privateRunAudience: bogus })),
        `audience=${String(bogus)} must be refused`
      ).toBeNull();
    }
  });

  it('[REG] REJECTS a LONE audience with no privateRun marker', async () => {
    // A half-stamped token reads like a private-run token to anyone inspecting it and is
    // exempt from nothing. The signer refuses to produce the shape; this is the
    // consume-side half, for the same reason the `privateRun`+`dev` pair is re-checked
    // here — `signRaw` bypasses the signer entirely, so this tests the VERIFIER.
    expect(await verifyBlockToken(await signRaw({ privateRunAudience: 'moderator' }))).toBeNull();
    expect(await verifyBlockToken(await signRaw({ privateRunAudience: 'owner' }))).toBeNull();
  });

  it('[INV] NEGATIVE CONTROL: a valid pair still verifies — the refusal is the SHAPE', async () => {
    // Without this, a mutant rejecting EVERY token carrying an audience passes all three
    // rows above while breaking the feature completely.
    const ok = await verifyBlockToken(
      await signRaw({ privateRun: true, privateRunAudience: 'moderator' })
    );
    expect(ok).not.toBeNull();
    expect(ok?.privateRun).toBe(true);
    expect(ok?.privateRunAudience).toBe('moderator');
  });

  it('[INV] privateRun does NOT widen the token lifetime — only `dev` selects the 4h cap', async () => {
    // Pinned because the two claims sit adjacent in the signer and a future reader
    // could reasonably assume a private run needs the long TTL. It does not: the
    // 4h cap belongs to `dev:live`, and a private run deliberately keeps the
    // ordinary 15-minute age cap. An `iat` older than 15 minutes must therefore
    // still be refused with privateRun set.
    const key = await importPrivateKey();
    const kid = await configuredKid();
    const stale = Math.floor(Date.now() / 1000) - 60 * 30; // 30 min ago
    const token = await new SignJWT({ ...baseClaims, sub: 'user:1', privateRun: true })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid })
      .setIssuer('civitai')
      .setAudience('civitai-app-block')
      .setSubject('user:1')
      .setJti('test-jti-private-run-stale')
      .setIssuedAt(stale)
      .setNotBefore(stale)
      .setExpirationTime(stale + 60 * 60 * 4)
      .sign(key);
    expect(await verifyBlockToken(token)).toBeNull();
  });

  // ---- Maturity claim shape guard (from #2670, redundant cross-check) -----
  // The maxBrowsingLevel claim is optional (absent on legacy tokens), but if
  // PRESENT it must be a finite number — a forged non-numeric value is rejected
  // outright so the generation clamp never coerces a junk ceiling.
  async function kidForCurrentKey(): Promise<string> {
    const { BlockTokenService } = await import('~/server/services/block-token.service');
    return BlockTokenService.getJwks().keys[0].kid;
  }

  it('passes through a valid numeric maxBrowsingLevel + domain claim', async () => {
    const { BlockTokenService } = await import('~/server/services/block-token.service');
    const r = await BlockTokenService.sign({
      userId: 1,
      ...baseClaims,
      domain: 'green',
      maxBrowsingLevel: 3,
    });
    const claims = await verifyBlockToken(r.token);
    expect(claims).not.toBeNull();
    expect(claims?.maxBrowsingLevel).toBe(3);
    expect(claims?.domain).toBe('green');
  });

  it('rejects a token whose maxBrowsingLevel claim is non-numeric (forged)', async () => {
    const key = await importPrivateKey();
    const kid = await kidForCurrentKey();
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({ ...baseClaims, sub: 'user:1', maxBrowsingLevel: 'all' })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid })
      .setIssuer('civitai')
      .setAudience('civitai-app-block')
      .setSubject('user:1')
      .setIssuedAt(now)
      .setNotBefore(now)
      .setExpirationTime(now + 600)
      .sign(key);
    expect(await verifyBlockToken(token)).toBeNull();
  });

  it('rejects a token whose maxBrowsingLevel claim is NaN/Infinity', async () => {
    const key = await importPrivateKey();
    const kid = await kidForCurrentKey();
    const now = Math.floor(Date.now() / 1000);
    // JSON has no NaN literal; jose serializes it, but a forger could emit one
    // via a raw payload. Simulate the post-parse shape with a non-finite number
    // surrogate (a stringy huge value is the realistic forge vector handled
    // above; here we assert the Number.isFinite guard via an object).
    const token = await new SignJWT({
      ...baseClaims,
      sub: 'user:1',
      maxBrowsingLevel: [3] as unknown as number,
    })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid })
      .setIssuer('civitai')
      .setAudience('civitai-app-block')
      .setSubject('user:1')
      .setIssuedAt(now)
      .setNotBefore(now)
      .setExpirationTime(now + 600)
      .sign(key);
    expect(await verifyBlockToken(token)).toBeNull();
  });

  it('accepts a token that OMITS the maturity claim (legacy) — consumer fails closed', async () => {
    const { BlockTokenService } = await import('~/server/services/block-token.service');
    const r = await BlockTokenService.sign({ userId: 1, ...baseClaims });
    const claims = await verifyBlockToken(r.token);
    expect(claims).not.toBeNull();
    expect(claims?.maxBrowsingLevel).toBeUndefined();
  });
});

/**
 * Dev-token 4h lifetime + the per-token-type max-age cap.
 *
 * The dev-token endpoint mints with `dev: true` → a 4h lifetime + a `dev:true`
 * claim. `verifyBlockToken` reads that claim (AFTER the RS256 signature is
 * verified) to pick the max-age cap: 4h for dev, 15min for everything else.
 * This replaces the old global `maxTokenAge: '15m'` that would have rejected any
 * 4h dev token. These tests pin:
 *   - a dev token verifies < 4h and surfaces dev:true,
 *   - a dev token is REJECTED past 4h (cap is enforced, not unbounded),
 *   - a non-dev token is still rejected past 15min (prod lifetime unchanged) and
 *     accepted under 15min,
 *   - a non-boolean `dev` claim is rejected (shape guard),
 *   - a tampered-signature token carrying dev:true fails the signature gate
 *     (you can't forge dev:true).
 */
describe('dev-token 4h lifetime + per-type max-age cap', () => {
  const HOUR = 60 * 60;

  async function importPrivateKey() {
    const { importPKCS8 } = await import('jose');
    const { env } = await import('~/env/server');
    return importPKCS8(env.BLOCK_TOKEN_PRIVATE_KEY as string, 'RS256');
  }

  // Derive the kid the verifier expects from a real service-minted token.
  async function configuredKid(): Promise<string> {
    const { BlockTokenService } = await import('~/server/services/block-token.service');
    return BlockTokenService.getJwks().keys[0].kid;
  }

  const baseClaims = {
    blockId: 'b',
    appId: 'a',
    appBlockId: 'apb_a',
    blockInstanceId: 'bki_a',
    scopes: ['models:read:self'],
    ctx: { modelId: 1 },
  };

  /**
   * Sign a token whose `iat`/`exp` are anchored at `ageSeconds` AGO (so we can
   * simulate a token that has been alive for an arbitrary duration without
   * waiting). `exp` is set to iat + `lifetimeSeconds` so jwtVerify's own `exp`
   * check is satisfied independently of the age cap under test. `dev` and other
   * claim overrides pass through `extra`.
   */
  async function signAged(opts: {
    ageSeconds: number;
    lifetimeSeconds: number;
    extra?: Record<string, unknown>;
  }): Promise<string> {
    const key = await importPrivateKey();
    const kid = await configuredKid();
    const now = Math.floor(Date.now() / 1000);
    const iat = now - opts.ageSeconds;
    const exp = iat + opts.lifetimeSeconds;
    return new SignJWT({ ...baseClaims, sub: 'user:1', ...(opts.extra ?? {}) })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid })
      .setIssuer('civitai')
      .setAudience('civitai-app-block')
      .setSubject('user:1')
      .setJti('test-jti')
      .setIssuedAt(iat)
      .setNotBefore(iat)
      .setExpirationTime(exp)
      .sign(key);
  }

  it('a real dev-token mint (BlockTokenService.sign dev:true) verifies and carries dev:true at age < 4h', async () => {
    const { BlockTokenService } = await import('~/server/services/block-token.service');
    const r = await BlockTokenService.sign({ userId: 1, ...baseClaims, dev: true });
    // ~4h exp proves the longer lifetime was applied at sign time.
    const ttl = (new Date(r.expiresAt).getTime() - Date.now()) / 1000;
    expect(ttl).toBeGreaterThan(4 * HOUR - 120);
    expect(ttl).toBeLessThanOrEqual(4 * HOUR + 5);
    const claims = await verifyBlockToken(r.token);
    expect(claims).not.toBeNull();
    expect(claims?.dev).toBe(true);
  });

  it('accepts a dev token aged 3h (under the 4h cap, exp still valid)', async () => {
    // exp must outlive the age (a 4h-lifetime token at 3h is still valid).
    const token = await signAged({
      ageSeconds: 3 * HOUR,
      lifetimeSeconds: 4 * HOUR,
      extra: { dev: true },
    });
    const claims = await verifyBlockToken(token);
    expect(claims).not.toBeNull();
    expect(claims?.dev).toBe(true);
  });

  it('REJECTS a dev token aged past 4h (cap is enforced, not unbounded)', async () => {
    // Sign with a deliberately over-long lifetime (5h) so jwtVerify's exp check
    // PASSES — isolating the per-type age cap as the thing that rejects. A
    // 4h05m-old token is past the 4h cap (+30s slack) → null. This is exactly
    // the "signer bug emitting a too-long exp" the belt defends against.
    const token = await signAged({
      ageSeconds: 4 * HOUR + 5 * 60,
      lifetimeSeconds: 5 * HOUR,
      extra: { dev: true },
    });
    expect(await verifyBlockToken(token)).toBeNull();
  });

  it('accepts a non-dev (default) token under 15min', async () => {
    const token = await signAged({ ageSeconds: 10 * 60, lifetimeSeconds: 15 * 60 });
    const claims = await verifyBlockToken(token);
    expect(claims).not.toBeNull();
    expect(claims?.dev).toBeUndefined();
  });

  it('REJECTS a non-dev (default) token past 15min — prod lifetime unchanged', async () => {
    // Over-long 4h lifetime so exp passes; the 15min default cap rejects it.
    // This proves removing the global maxTokenAge did NOT widen production: a
    // non-dev token still can't outlive 15min even if its exp says otherwise.
    const token = await signAged({ ageSeconds: 20 * 60, lifetimeSeconds: 4 * HOUR });
    expect(await verifyBlockToken(token)).toBeNull();
  });

  it('REJECTS a non-dev token past 15min even with dev:false (fails safe to the short cap)', async () => {
    const token = await signAged({
      ageSeconds: 20 * 60,
      lifetimeSeconds: 4 * HOUR,
      extra: { dev: false },
    });
    expect(await verifyBlockToken(token)).toBeNull();
  });

  it('REJECTS a token whose dev claim is non-boolean (shape guard)', async () => {
    // A string/number dev claim is rejected outright so the age-cap branch can
    // trust the boolean. (And a stringy "true" can never sneak into the 4h cap.)
    expect(
      await verifyBlockToken(
        await signAged({ ageSeconds: 60, lifetimeSeconds: 4 * HOUR, extra: { dev: 'true' } })
      )
    ).toBeNull();
    expect(
      await verifyBlockToken(
        await signAged({ ageSeconds: 60, lifetimeSeconds: 4 * HOUR, extra: { dev: 1 } })
      )
    ).toBeNull();
  });

  it('CANNOT forge dev:true — a tampered-signature token with dev:true fails verification', async () => {
    // Take a valid dev token and corrupt its signature segment. The RS256
    // signature gate (jwtVerify) runs BEFORE the dev claim is read, so a forged
    // dev:true never reaches the 4h cap.
    const good = await signAged({
      ageSeconds: 60,
      lifetimeSeconds: 4 * HOUR,
      extra: { dev: true },
    });
    const [h, p] = good.split('.');
    // Re-sign nothing — just mangle the signature so the key check fails.
    const tampered = `${h}.${p}.AAAA${good.split('.')[2].slice(4)}`;
    expect(await verifyBlockToken(tampered)).toBeNull();
  });
});
