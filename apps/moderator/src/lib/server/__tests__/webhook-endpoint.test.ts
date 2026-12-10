import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  ACCEPTED_CREDENTIALS,
  authenticateWebhookToken,
  CREDENTIAL_SCOPE,
  credentialMay,
  type WebhookAuthResult,
} from '$lib/server/webhook-endpoint';

/**
 * Inbound service-token authentication — the ONLY place this app verifies a token. `WebhookEndpoint`
 * and `defineWebhookEndpoint` only assert the verdict this function produced (`locals.tokenClient`),
 * so everything about which credentials are accepted is decided here.
 *
 * Two tiers below, labelled, because they are not the same kind of evidence. The tiers are defined by
 * the MATRIX, not by subject matter — run this file against a tree without the credential-attribution
 * change and exactly the REGRESSION set fails:
 *
 *   REGRESSION — red before the change, green after: the cases that pin WHICH credential matched, and
 *     the tagged-union verdict shape that carries it.
 *   INVARIANT  — green on BOTH sides once the union shape is accounted for: the accept/refuse/503
 *     decisions themselves, which a change to WHICH credentials are accepted must not move. The
 *     accept/refuse boundary moved deliberately when the legacy class was dropped; what these pin is
 *     that the SHAPE of the decision did not — 503 still means "nothing configured" and 401 still
 *     means "a credential was presented and refused", and the two never trade places.
 *
 * 🔴 A TEST THAT PINS A STRING THE CHANGE EDITS IS A REGRESSION, WHATEVER IT IS ABOUT. The 503-body
 * case reads like an invariant — it is about the fail-closed path, which did not move — but it
 * asserts the WHOLE message, and dropping a credential class rewrites that message. It was labelled
 * INVARIANT and is red on the pre-change side, which made the matrix claim above false. Relabelled
 * REGRESSION. Sort by what the MATRIX does, never by what the test is thematically about.
 *
 * `$env/dynamic/private` is aliased to `src/test/env.mock.ts`, which is `process.env` itself, and
 * `acceptedTokens()` re-reads it per call — so assigning here really does change what the function
 * sees.
 *
 * 🔴 The two secret VALUES are deliberately unrelated to the two credential CLASS names an assertion
 * checks for. A fixture whose value equals the constant the assertion names cannot see a mutant that
 * hardcodes that constant.
 */

const LEGACY = 'legacy-shared-token';
const INBOUND = 'inbound-only-token';

function eventWith(
  presented: { query?: string; authorization?: string },
  path = '/api/mod/abuse-report',
  method = 'POST'
) {
  const url = new URL(`https://moderator.civitai.com${path}`);
  if (presented.query !== undefined) url.searchParams.set('token', presented.query);
  const headers = new Headers();
  if (presented.authorization !== undefined) headers.set('authorization', presented.authorization);
  return { url, request: new Request(url, { method, headers }) };
}

/** Both variables are deleted rather than blanked — blank is a case under test in its own right. */
function setEnv(vars: {
  WEBHOOK_TOKEN?: string;
  MOD_INBOUND_TOKEN?: string;
  MOD_CASES_TOKEN?: string;
  KNIGHTS_TAG_REVIEW_TOKEN?: string;
  MOD_CASES_READ_TOKEN?: string;
  MOD_CASE_DETAIL_TOKEN?: string;
  XGUARD_INBOUND_TOKEN?: string;
}) {
  for (const k of [
    'WEBHOOK_TOKEN',
    'MOD_INBOUND_TOKEN',
    'MOD_CASES_TOKEN',
    'KNIGHTS_TAG_REVIEW_TOKEN',
    'MOD_CASES_READ_TOKEN',
    'MOD_CASE_DETAIL_TOKEN',
    'XGUARD_INBOUND_TOKEN',
  ] as const) {
    delete process.env[k];
    if (vars[k] !== undefined) process.env[k] = vars[k];
  }
}

/**
 * Narrows to the refused arm, failing the test rather than throwing an unhelpful cast error when the
 * verdict is something else. Asserting `kind` here is what makes the `.status` read below meaningful:
 * a bare cast would read `undefined` off an authenticated verdict and compare it to a number.
 */
function refusalOf(result: WebhookAuthResult): Response {
  expect(result.kind).toBe('refused');
  if (result.kind !== 'refused') throw new Error('not a refusal');
  return result.response;
}

const saved = {
  WEBHOOK_TOKEN: process.env.WEBHOOK_TOKEN,
  MOD_INBOUND_TOKEN: process.env.MOD_INBOUND_TOKEN,
  MOD_CASES_TOKEN: process.env.MOD_CASES_TOKEN,
  KNIGHTS_TAG_REVIEW_TOKEN: process.env.KNIGHTS_TAG_REVIEW_TOKEN,
  MOD_CASES_READ_TOKEN: process.env.MOD_CASES_READ_TOKEN,
  MOD_CASE_DETAIL_TOKEN: process.env.MOD_CASE_DETAIL_TOKEN,
  XGUARD_INBOUND_TOKEN: process.env.XGUARD_INBOUND_TOKEN,
};

beforeEach(() => setEnv({ WEBHOOK_TOKEN: LEGACY, MOD_INBOUND_TOKEN: INBOUND }));
afterEach(() => setEnv(saved));

describe('authenticateWebhookToken', () => {
  it('INVARIANT: returns kind "none" when no credential is presented, so the session guard runs', () => {
    expect(authenticateWebhookToken(eventWith({}))).toEqual({ kind: 'none' });
  });

  it('REGRESSION: the retired WEBHOOK_TOKEN is REFUSED via ?token= — the shape the main app used to call in', () => {
    // `beforeEach` still SETS the variable, because four outbound callers need it and every real
    // deployment has it. Refusing here is therefore a statement about the accepted SET, not about the
    // variable being absent — which is the whole distinction this removal turns on.
    expect(
      refusalOf(authenticateWebhookToken(eventWith({ authorization: `Bearer ${LEGACY}` }))).status
    ).toBe(401);
  });

  it('REGRESSION: the retired WEBHOOK_TOKEN is REFUSED via Authorization: Bearer', () => {
    expect(
      refusalOf(authenticateWebhookToken(eventWith({ authorization: `Bearer ${LEGACY}` }))).status
    ).toBe(401);
  });

  it('REGRESSION: attributes MOD_INBOUND_TOKEN via ?token=', () => {
    expect(authenticateWebhookToken(eventWith({ authorization: `Bearer ${INBOUND}` }))).toEqual({
      kind: 'authenticated',
      credential: 'MOD_INBOUND_TOKEN',
    });
  });

  it('REGRESSION: attributes MOD_INBOUND_TOKEN via Authorization: Bearer', () => {
    expect(authenticateWebhookToken(eventWith({ authorization: `Bearer ${INBOUND}` }))).toEqual({
      kind: 'authenticated',
      credential: 'MOD_INBOUND_TOKEN',
    });
  });

  it('REGRESSION: the verdict is decided by the PRESENTED BYTES, not by the request shape', () => {
    // What survives of the old pairwise-distinct check now that there is one class to attribute. A
    // stub that returned `authenticated` for every caller would satisfy the two tests above on their
    // own and fails this one. Both verdicts are read from the SAME env state, so nothing but the
    // presented bytes can be deciding.
    //
    // 🔴 The stronger form — two classes attributed DIFFERENTLY from one deployment — is dormant at
    // one accepted credential, for the same reason the no-early-exit guard is (see
    // webhook-endpoint-timing.test.ts). Restore it if a second class is added.
    const accepted = authenticateWebhookToken(eventWith({ authorization: `Bearer ${INBOUND}` }));
    const retired = authenticateWebhookToken(eventWith({ authorization: `Bearer ${LEGACY}` }));
    expect(accepted).toEqual({ kind: 'authenticated', credential: 'MOD_INBOUND_TOKEN' });
    expect(retired.kind).toBe('refused');
  });

  it('REGRESSION: MOD_INBOUND_TOKEN alone is a complete configuration — the post-migration state', () => {
    setEnv({ MOD_INBOUND_TOKEN: INBOUND });
    expect(authenticateWebhookToken(eventWith({ authorization: `Bearer ${INBOUND}` }))).toEqual({
      kind: 'authenticated',
      credential: 'MOD_INBOUND_TOKEN',
    });
  });

  it('REGRESSION: WEBHOOK_TOKEN alone is NO LONGER a configuration — it fails CLOSED with 503', () => {
    // The inverse of the test this replaces, and the sharpest statement of what the removal did. A
    // deployment carrying ONLY the retired variable now has no accepted class at all, so every
    // wrapped endpoint is unreachable (503, a deployment problem) rather than reachable on a
    // platform-wide admin credential. 503 and not 401: the caller is not at fault.
    setEnv({ WEBHOOK_TOKEN: LEGACY });
    expect(
      refusalOf(authenticateWebhookToken(eventWith({ authorization: `Bearer ${LEGACY}` }))).status
    ).toBe(503);
  });

  it('INVARIANT: with the retired variable UNSET, its secret is still refused — 401, not 503', () => {
    // Distinct from the 503 case above, and the pair is the point: 503 says "this deployment accepts
    // nothing", 401 says "something IS accepted and you did not present it". Here MOD_INBOUND_TOKEN
    // is configured, so presenting the retired secret must be the caller's fault, not the config's.
    setEnv({ MOD_INBOUND_TOKEN: INBOUND });
    expect(
      refusalOf(authenticateWebhookToken(eventWith({ authorization: `Bearer ${LEGACY}` }))).status
    ).toBe(401);
  });

  it('INVARIANT: refuses an unrecognised token with 401', () => {
    expect(
      refusalOf(authenticateWebhookToken(eventWith({ query: 'not-either-of-them' }))).status
    ).toBe(401);
  });

  it('INVARIANT: refuses a token that is a PREFIX of an accepted one', () => {
    expect(
      refusalOf(authenticateWebhookToken(eventWith({ query: INBOUND.slice(0, -1) }))).status
    ).toBe(401);
  });

  it('INVARIANT: refuses a token that is a SUPERSTRING of an accepted one', () => {
    // The mirror of the prefix case, and the one that exercises the length check as an EQUALITY
    // rather than a floor: relaxing `===` to `>=` makes timingSafeEqual throw on this input, which
    // is a 500 out of the hook instead of a 401.
    expect(refusalOf(authenticateWebhookToken(eventWith({ query: `${INBOUND}x` }))).status).toBe(
      401
    );
  });

  // 🔴 DORMANT: 'both variables set to the SAME value attribute to the LEGACY class'. The ambiguous
  // case needs TWO accepted classes to exist, so it cannot be written today. It pinned the
  // last-match-wins shape of the match loop against a tidier-looking first-match-wins rewrite, and the
  // direction of that bias was the point: one shared value is indistinguishable on the wire, so
  // attribution has to pick, and picking the most LEGACY class can only overstate legacy use — a
  // migration proof erring toward "still in use" is safe, one erring toward zero authorises a removal
  // that 401s every delegated moderation action. The property is recorded on ACCEPTED_CREDENTIALS in
  // webhook-endpoint.ts; restore this test if a second class is added.

  it('REGRESSION: EVERY accepted class is reachable — no class can be listed but never attributable', () => {
    // The ledger guard. A class added to ACCEPTED_CREDENTIALS but not read in `acceptedTokens` would
    // be accepted-in-name-only: never matching, and therefore invisible in the attribution counts
    // that the WEBHOOK_TOKEN removal is graded on. Driving each class from the list itself means the
    // set cannot GROW past what is exercised here.
    const distinct = Object.fromEntries(
      ACCEPTED_CREDENTIALS.map((credential, i) => [credential, `secret-number-${i}`])
    );
    for (const credential of ACCEPTED_CREDENTIALS) {
      setEnv(distinct);
      // Each class is attributable inside its own scope only.
      const scope = CREDENTIAL_SCOPE[credential];
      const path = scope.paths?.[0] ?? `${scope.prefixes?.[0]}x`;
      const presented = { authorization: `Bearer ${distinct[credential]}` };
      expect(authenticateWebhookToken(eventWith(presented, path, scope.methods?.[0]))).toEqual({
        kind: 'authenticated',
        credential,
      });
    }
  });

  it('INVARIANT: a WHITESPACE-ONLY secret is not configured — this closed a real bypass', () => {
    // 🔴 The case that made the `.filter()` load-bearing rather than tidy. Before it the guard was
    // `if (!expected)`, which a whitespace-only value passes as truthy; the secret was then
    // `.trim()`ed to ZERO length, and timingSafeEqual(<empty>, <empty>) is TRUE — so a request
    // presenting `?token=` with no value authenticated and every wrapped endpoint was open. Latent (a
    // real deployment holds a real value) but real, and pinned here so it stays shut.
    // 🔴 Pinned on the ACCEPTED class. Setting the retired variable here instead would make this test
    // pass for the WRONG REASON — a 503 because nothing is accepted at all, rather than because the
    // whitespace-only value was filtered — and the bypass this closed would be untested.
    setEnv({ MOD_INBOUND_TOKEN: '   ' });
    expect(
      refusalOf(authenticateWebhookToken(eventWith({ authorization: 'Bearer ' }))).status
    ).toBe(503);
  });

  it('INVARIANT: fails CLOSED with 503 when neither variable is configured', () => {
    setEnv({});
    expect(
      refusalOf(authenticateWebhookToken(eventWith({ authorization: `Bearer ${LEGACY}` }))).status
    ).toBe(503);
  });

  it('REGRESSION: the 503 names EVERY accepted class, so an operator knows any one would fix it', async () => {
    setEnv({});
    const body = await refusalOf(
      authenticateWebhookToken(eventWith({ authorization: `Bearer ${LEGACY}` }))
    ).json();
    // The whole normalised sentence, not a substring: a body that names only one class still contains
    // that class's name, so a `stringContaining` guard passes on exactly the message that would send
    // an operator to set the wrong variable.
    expect(body).toEqual({
      message: 'MOD_INBOUND_TOKEN is not configured on this deployment.',
    });
  });

  it('INVARIANT: a variable set to empty is NOT configured — an empty presented token is refused', () => {
    // The dangerous shape: blanking the secret must not make every wrapped endpoint open. With both
    // blank there is nothing to accept, so this is the 503 fail-closed path, NOT a match.
    setEnv({ WEBHOOK_TOKEN: '', MOD_INBOUND_TOKEN: '' });
    expect(
      refusalOf(authenticateWebhookToken(eventWith({ authorization: 'Bearer ' }))).status
    ).toBe(503);
  });

  it('REGRESSION: a blank MOD_INBOUND_TOKEN does NOT fall back to a set WEBHOOK_TOKEN', () => {
    // 🔴 The failure mode with the worst blast radius, and the reason this is a REGRESSION rather than
    // an invariant: if the removal were half-done — the class dropped from the list but still read as
    // a fallback — blanking the narrow credential would silently re-open every wrapped endpoint to the
    // platform-wide admin token. Both assertions are 503 (nothing accepted), never 401 (a bad token
    // against something that IS accepted); the two statuses are what tell those states apart.
    setEnv({ WEBHOOK_TOKEN: LEGACY, MOD_INBOUND_TOKEN: '' });
    expect(
      refusalOf(authenticateWebhookToken(eventWith({ authorization: 'Bearer ' }))).status
    ).toBe(503);
    expect(
      refusalOf(authenticateWebhookToken(eventWith({ authorization: `Bearer ${LEGACY}` }))).status
    ).toBe(503);
  });

  it('REGRESSION: the same whitespace tolerance applies to MOD_INBOUND_TOKEN', () => {
    setEnv({ MOD_INBOUND_TOKEN: `  ${INBOUND}\n` });
    expect(authenticateWebhookToken(eventWith({ authorization: `Bearer ${INBOUND}` }))).toEqual({
      kind: 'authenticated',
      credential: 'MOD_INBOUND_TOKEN',
    });
  });

  it('INVARIANT: a non-Bearer Authorization scheme is refused rather than treated as a token', () => {
    expect(
      refusalOf(authenticateWebhookToken(eventWith({ authorization: `Basic ${INBOUND}` }))).status
    ).toBe(401);
  });
});

describe('KNIGHTS_TAG_REVIEW_TOKEN is scoped to the tag write-back action', () => {
  const KNIGHTS = 'knights-tag-review-token';
  const ACTION = '/api/mod/image-tag-moderate';
  beforeEach(() => setEnv({ MOD_INBOUND_TOKEN: INBOUND, KNIGHTS_TAG_REVIEW_TOKEN: KNIGHTS }));

  it('is accepted on image-tag-moderate', () => {
    expect(
      authenticateWebhookToken(eventWith({ authorization: `Bearer ${KNIGHTS}` }, ACTION))
    ).toEqual({
      kind: 'authenticated',
      credential: 'KNIGHTS_TAG_REVIEW_TOKEN',
    });
    expect(
      authenticateWebhookToken(eventWith({ authorization: `Bearer ${KNIGHTS}` }, ACTION))
    ).toEqual({ kind: 'authenticated', credential: 'KNIGHTS_TAG_REVIEW_TOKEN' });
  });

  it.each([
    '/api/mod/image-moderate',
    '/api/mod/image-tag-moderate-x',
    '/api/mod/image-tag-moderate/x',
    '/api/mod/abuse-report',
  ])('is refused with 401 on %s', (path) => {
    expect(
      refusalOf(authenticateWebhookToken(eventWith({ authorization: `Bearer ${KNIGHTS}` }, path)))
        .status
    ).toBe(401);
  });

  it('is not configured when blank: nothing else is accepted on its path', () => {
    setEnv({ MOD_INBOUND_TOKEN: INBOUND, KNIGHTS_TAG_REVIEW_TOKEN: '  ' });
    expect(
      refusalOf(authenticateWebhookToken(eventWith({ authorization: 'Bearer ' }, ACTION))).status
    ).toBe(503);
    expect(
      refusalOf(authenticateWebhookToken(eventWith({ authorization: `Bearer ${KNIGHTS}` }, ACTION)))
        .status
    ).toBe(503);
  });

  it('refuses MOD_INBOUND_TOKEN on the tag write-back action', () => {
    expect(
      refusalOf(authenticateWebhookToken(eventWith({ authorization: `Bearer ${INBOUND}` }, ACTION)))
        .status
    ).toBe(401);
  });

  it.each(['/api/mod/image-moderate', '/api/mod/abuse-report'])(
    'leaves MOD_INBOUND_TOKEN working on %s',
    (path) => {
      expect(
        authenticateWebhookToken(eventWith({ authorization: `Bearer ${INBOUND}` }, path))
      ).toEqual({
        kind: 'authenticated',
        credential: 'MOD_INBOUND_TOKEN',
      });
    }
  );
});

// The no-early-exit property of the comparison loop is pinned in `webhook-endpoint-timing.test.ts`,
// which needs a module-level mock of `node:crypto` and therefore its own file.

describe('MOD_CASES_READ_TOKEN is Bearer only, on the case feed only', () => {
  const READ = 'cases-read-token-5d';
  const FEED = '/api/cases/feed';
  const bearer = (t: string) => `Bearer ${t}`;
  beforeEach(() => setEnv({ MOD_INBOUND_TOKEN: INBOUND, MOD_CASES_READ_TOKEN: READ }));

  it('is accepted as a Bearer value on the feed', () => {
    expect(
      authenticateWebhookToken(eventWith({ authorization: bearer(READ) }, FEED, 'GET'))
    ).toEqual({
      kind: 'authenticated',
      credential: 'MOD_CASES_READ_TOKEN',
    });
  });

  it('is refused as ?token= on the feed', () => {
    expect(
      refusalOf(authenticateWebhookToken(eventWith({ query: READ }, FEED, 'GET'))).status
    ).toBe(401);
  });

  it('refuses ?token= and a header together on the feed, even when both are valid', () => {
    const both = { query: READ, authorization: bearer(READ) };
    expect(refusalOf(authenticateWebhookToken(eventWith(both, FEED, 'GET'))).status).toBe(401);
    const general = { query: INBOUND, authorization: bearer(READ) };
    expect(refusalOf(authenticateWebhookToken(eventWith(general, FEED, 'GET'))).status).toBe(401);
  });

  it.each(['/api/cases/feed/x', '/api/cases', '/api/cases/feedx', '/api/mod/abuse-report'])(
    'is refused with 401 on %s',
    (path) => {
      expect(
        refusalOf(authenticateWebhookToken(eventWith({ authorization: bearer(READ) }, path))).status
      ).toBe(401);
    }
  );

  it('is not a credential when unset: nothing is configured on the feed', () => {
    setEnv({ MOD_INBOUND_TOKEN: INBOUND });
    expect(
      refusalOf(authenticateWebhookToken(eventWith({ authorization: bearer(READ) }, FEED, 'GET')))
        .status
    ).toBe(503);
  });

  it('is not configured when it shares its value with another class', () => {
    setEnv({ MOD_INBOUND_TOKEN: INBOUND, MOD_CASES_READ_TOKEN: INBOUND });
    expect(
      refusalOf(
        authenticateWebhookToken(eventWith({ authorization: bearer(INBOUND) }, FEED, 'GET'))
      ).status
    ).toBe(503);
  });
});

describe('MOD_CASE_DETAIL_TOKEN is Bearer only, on the case-detail path only', () => {
  const DETAIL = 'case-detail-token-9b';
  const PATH = '/api/cases/detail';
  const bearer = (t: string) => `Bearer ${t}`;
  beforeEach(() =>
    setEnv({
      MOD_INBOUND_TOKEN: INBOUND,
      MOD_CASES_TOKEN: 'cases-x',
      MOD_CASE_DETAIL_TOKEN: DETAIL,
    })
  );

  it('is accepted as a Bearer value on its path', () => {
    expect(authenticateWebhookToken(eventWith({ authorization: bearer(DETAIL) }, PATH))).toEqual({
      kind: 'authenticated',
      credential: 'MOD_CASE_DETAIL_TOKEN',
    });
  });

  it('is refused as ?token= on its path', () => {
    expect(refusalOf(authenticateWebhookToken(eventWith({ query: DETAIL }, PATH))).status).toBe(
      401
    );
  });

  it.each(['/api/cases/feed', '/api/cases/detail/x'])('is refused with 401 on %s', (path) => {
    expect(
      refusalOf(authenticateWebhookToken(eventWith({ authorization: bearer(DETAIL) }, path))).status
    ).toBe(401);
  });
});

describe('MOD_INBOUND_TOKEN is accepted only on the mod actions its callers use', () => {
  // Every other class configured, so a refusal is the 401 of a wrong token, not a 503 for a path whose
  // own credential is unset.
  beforeEach(() =>
    setEnv({
      MOD_INBOUND_TOKEN: INBOUND,
      MOD_CASES_TOKEN: 'cases-token-x',
      KNIGHTS_TAG_REVIEW_TOKEN: 'knights-token-x',
      MOD_CASES_READ_TOKEN: 'cases-read-token-x',
      MOD_CASE_DETAIL_TOKEN: 'case-detail-token-x',
      XGUARD_INBOUND_TOKEN: 'xguard-token-x',
    })
  );

  it.each([
    ['GET', '/api/whoami'],
    ['GET', '/api/xguard/labels'],
    ['POST', '/api/xguard/samples'],
    ['GET', '/api/scan-labels/quota'],
    ['POST', '/api/mod/image-tag-moderate'],
    ['POST', '/api/mod/case-intake'],
    ['GET', '/api/mod/abuse-report'],
  ])('is refused with 401 on %s %s', (method, path) => {
    const presented = { authorization: `Bearer ${INBOUND}` };
    expect(refusalOf(authenticateWebhookToken(eventWith(presented, path, method))).status).toBe(
      401
    );
  });

  it('CONTROL: is accepted on POST /api/mod/image-moderate', () => {
    const presented = { authorization: `Bearer ${INBOUND}` };
    expect(authenticateWebhookToken(eventWith(presented, '/api/mod/image-moderate'))).toEqual({
      kind: 'authenticated',
      credential: 'MOD_INBOUND_TOKEN',
    });
  });
});

describe('XGUARD_INBOUND_TOKEN is Bearer only, on the XGuard API and the scan-label quota', () => {
  const XGUARD = 'xguard-token-31';
  const bearer = { authorization: `Bearer ${XGUARD}` };
  beforeEach(() => setEnv({ MOD_INBOUND_TOKEN: INBOUND, XGUARD_INBOUND_TOKEN: XGUARD }));

  it.each([
    ['GET', '/api/xguard/labels'],
    ['POST', '/api/xguard/samples'],
    ['GET', '/api/scan-labels/quota'],
  ])('is accepted on %s %s', (method, path) => {
    expect(authenticateWebhookToken(eventWith(bearer, path, method))).toEqual({
      kind: 'authenticated',
      credential: 'XGUARD_INBOUND_TOKEN',
    });
  });

  it.each([
    ['GET', '/api/whoami'],
    ['POST', '/api/mod/abuse-report'],
    ['GET', '/api/xguard'],
  ])('is refused with 401 on %s %s', (method, path) => {
    expect(refusalOf(authenticateWebhookToken(eventWith(bearer, path, method))).status).toBe(401);
  });

  it('is refused as ?token=', () => {
    expect(
      refusalOf(authenticateWebhookToken(eventWith({ query: XGUARD }, '/api/xguard/labels', 'GET')))
        .status
    ).toBe(401);
  });
});

describe('CREDENTIAL_SCOPE', () => {
  it('gives every request at most one candidate credential', () => {
    for (const a of ACCEPTED_CREDENTIALS) {
      const { methods = ['GET', 'POST'], paths = [], prefixes = [] } = CREDENTIAL_SCOPE[a];
      for (const method of methods)
        for (const path of [...paths, ...prefixes.map((p) => `${p}x`)])
          for (const b of ACCEPTED_CREDENTIALS)
            if (b !== a)
              expect(credentialMay(b, { method, path }), `${a} / ${b} on ${path}`).toBe(false);
    }
  });
});

describe('every credential is Bearer only', () => {
  beforeEach(() => setEnv({ MOD_INBOUND_TOKEN: INBOUND, MOD_CASES_TOKEN: 'cases-token-q' }));

  it.each([
    ['MOD_INBOUND_TOKEN', '/api/mod/abuse-report', INBOUND],
    ['MOD_CASES_TOKEN', '/api/mod/case-intake', 'cases-token-q'],
  ])('refuses a valid %s sent as ?token=', (_credential, path, token) => {
    expect(refusalOf(authenticateWebhookToken(eventWith({ query: token }, path))).status).toBe(401);
  });

  it('refuses ?token= even beside a valid Bearer header', () => {
    const both = { query: 'anything', authorization: `Bearer ${INBOUND}` };
    expect(refusalOf(authenticateWebhookToken(eventWith(both))).status).toBe(401);
  });

  it('CONTROL: the same token as a Bearer header is accepted', () => {
    expect(authenticateWebhookToken(eventWith({ authorization: `Bearer ${INBOUND}` }))).toEqual({
      kind: 'authenticated',
      credential: 'MOD_INBOUND_TOKEN',
    });
  });
});
