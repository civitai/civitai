import { randomUUID } from 'crypto';
import type { JWTPayload } from 'jose';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { redisMock } from '~/__tests__/mocks/redis.mock';
import { issueActionsSubmitGrant } from '~/server/auth/actions-submit-grant';
import {
  ACTIONS_SUBMIT_APP_NOT_CREATED,
  ACTIONS_SUBMIT_KEY_SCOPE_REFUSED,
  ACTIONS_SUBMIT_REPOSITORY_MISMATCH,
  ACTIONS_SUBMIT_REPOSITORY_NOT_LINKED,
  APP_BLOCKS_AUTHOR_PERSONAL_KEY_REFUSED,
  AppBlocksAuthorCredentialRefusal,
  appBlocksAuthorCredentialRefusal,
} from '~/server/auth/full-user-credential';
import {
  authorizeActionsRunSubmit,
  type ActionsRepositoryLinkReadClient,
} from '~/server/services/blocks/actions-repository-link.service';
import {
  GithubActionsOidcRefusal,
  verifyGithubActionsOidcToken,
} from '~/server/services/blocks/github-actions-oidc.service';
import { assertMayAuthorAppBlocks } from '~/server/services/oauth/enforce-token-scope';
import { respondUnlessAppBlocksAuthorCredential } from '~/server/utils/require-full-scope-session';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * A personal API key may submit an App from GitHub Actions only with a GitHub Actions OIDC token
 * from the repository the app's owner linked. The whole decision runs for real here: jose's REMOTE
 * key set (`createRemoteJWKSet`, GitHub's JWKS URL), the verifier's issuer / audience / expiry /
 * signature checks, the link read, and `appBlocksAuthorCredentialRefusal`'s exception.
 *
 * 🔴 The ONLY thing replaced is the network: `fetch` of GitHub's JWKS URL answers with a key set
 * generated here (anything else it is asked for fails the test). The link read gets a raw-SQL
 * double passed as an argument, and Redis is the canonical shared mock. No civitai module is mocked.
 *
 * Fixture ids are distinct from each other and from every constant the code names, so a mutant that
 * compares the wrong field, or hardcodes one, cannot pass.
 */

const JWKS_URL = 'https://token.actions.githubusercontent.com/.well-known/jwks';
const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com';
const CIVITAI_AUDIENCE = 'civitai.com';
const KID = 'gh-actions-key-7';
const VERSION = '3.1.4';
const SHA = '5a4b3c2d1e0f9a8b7c6d5e4f3a2b1c0d9e8f7a6b';
const APP_BLOCK_ID = 'ab_tidepool_91';

const LINKED = {
  repository: 'reef-works/tidepool',
  repositoryId: '730041127',
  repositoryOwnerId: '5518820',
};
/** Another repository of the SAME owner: only the repository id differs from LINKED. */
const SIBLING_REPO = {
  repository: 'reef-works/tidepool-scratch',
  repositoryId: '730041555',
  repositoryOwnerId: LINKED.repositoryOwnerId,
};
const OTHER_REPO = {
  repository: 'mallory-x/tidepool-fork',
  repositoryId: '730041999',
  repositoryOwnerId: '9000123',
};

/**
 * A personal (`User`) key as `getSessionFromBearerToken` resolves it: narrow, but carrying the Apps
 * submit permission (the least a key needs to submit apps).
 */
const PERSONAL_KEY = {
  user: { id: 4417, isModerator: false },
  apiKeyId: 8801,
  apiKeyType: 'User' as const,
  subject: { type: 'apiKey' as const, id: 8801 },
  tokenScope: TokenScope.UserRead | TokenScope.AppBlocksSubmit,
};
/** The app's owner (who made the link); the key above is theirs. */
const OWNER_ID = PERSONAL_KEY.user.id;
const PREVIOUS_OWNER_ID = 3003;

const AUTH_ARGS = {
  credential: PERSONAL_KEY,
  appBlockId: APP_BLOCK_ID,
  appOwnerUserId: OWNER_ID,
  submittedByUserId: OWNER_ID,
};

let signingKey: CryptoKey;
let strangerKey: CryptoKey;
let jwksBody: string;
const fetchCalls: string[] = [];

beforeAll(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true });
  signingKey = pair.privateKey;
  const jwk = await exportJWK(pair.publicKey);
  jwksBody = JSON.stringify({ keys: [{ ...jwk, kid: KID, alg: 'RS256', use: 'sig' }] });
  strangerKey = (await generateKeyPair('RS256')).privateKey;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown) => {
      const url = input instanceof URL ? input.href : String(input);
      fetchCalls.push(url);
      if (url !== JWKS_URL) throw new Error(`unexpected fetch: ${url}`);
      return new Response(jwksBody, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    })
  );
});

afterAll(() => {
  vi.unstubAllGlobals();
});

function claims(repo: typeof LINKED, over: Record<string, unknown> = {}): JWTPayload {
  return {
    repository: repo.repository,
    repository_id: repo.repositoryId,
    repository_owner: repo.repository.split('/')[0],
    repository_owner_id: repo.repositoryOwnerId,
    repository_visibility: 'public',
    ref: `refs/tags/v${VERSION}`,
    ref_type: 'tag',
    sha: SHA,
    event_name: 'push',
    workflow_ref: `${repo.repository}/.github/workflows/release.yml@refs/tags/v${VERSION}`,
    run_id: '66120987',
    jti: randomUUID(),
    ...over,
  };
}

async function sign(
  payload: JWTPayload,
  opts: { iss?: string; aud?: string; iat?: number; exp?: number; key?: CryptoKey } = {}
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'RS256', kid: KID })
    .setIssuer(opts.iss ?? GITHUB_ISSUER)
    .setAudience(opts.aud ?? CIVITAI_AUDIENCE)
    .setIssuedAt(opts.iat ?? now - 20)
    .setExpirationTime(opts.exp ?? now + 280)
    .sign(opts.key ?? signingKey);
}

/** The link read's raw-SQL double: the app's stored link row, or none. */
function linkDb(
  row: typeof LINKED | null,
  linkedByUserId: number = OWNER_ID
): ActionsRepositoryLinkReadClient {
  return {
    $queryRaw: vi.fn(async () =>
      row
        ? [
            {
              repositoryId: row.repositoryId,
              repositoryOwnerId: row.repositoryOwnerId,
              repository: row.repository,
              linkedByUserId,
              linkedAt: new Date(),
            },
          ]
        : []
    ),
  };
}

/**
 * The submit decision as `submitVersion` makes it for a personal key: verify the token (for real,
 * through GitHub's remote key set), then `authorizeActionsRunSubmit` with the app's link.
 */
async function decide(
  token: string,
  link: typeof LINKED | null,
  opts: { credential?: typeof PERSONAL_KEY; linkedByUserId?: number } = {}
) {
  const run = await verifyGithubActionsOidcToken(token, {
    manifestVersion: VERSION,
    sourceCommit: SHA,
  });
  await authorizeActionsRunSubmit({
    db: linkDb(link, opts.linkedByUserId),
    credential: opts.credential ?? PERSONAL_KEY,
    appBlockId: APP_BLOCK_ID,
    appOwnerUserId: OWNER_ID,
    submittedByUserId: PERSONAL_KEY.user.id,
    run,
  });
  return run;
}

async function rejection(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => {
      throw new Error('expected a refusal');
    },
    (e: unknown) => e
  );
}

beforeEach(() => {
  redisMock.redis.set.mockClear();
  redisMock.redis.hSet.mockClear();
});

describe('personal API key + GitHub Actions OIDC token on submit', () => {
  it('a valid token from the linked repository: the submit is allowed', async () => {
    const run = await decide(await sign(claims(LINKED)), LINKED);
    expect(run.repositoryId).toBe(LINKED.repositoryId);
    // Positive control: the key came over GitHub's JWKS URL (the remote path ran), at least once
    // in this file (jose caches the set afterwards).
    expect(fetchCalls.length).toBeGreaterThanOrEqual(1);
    expect(fetchCalls.every((u) => u === JWKS_URL)).toBe(true);
  });

  it('a valid token for a DIFFERENT repository id: refused, and offered to the owner', async () => {
    const err = await rejection(decide(await sign(claims(OTHER_REPO)), LINKED));
    expect(err).toBeInstanceOf(AppBlocksAuthorCredentialRefusal);
    expect((err as Error).message).toBe(ACTIONS_SUBMIT_REPOSITORY_MISMATCH);
    expect(redisMock.redis.hSet).toHaveBeenCalledWith(
      `blocks:actions-repository-proposal:${APP_BLOCK_ID}`,
      OTHER_REPO.repositoryId,
      expect.stringContaining(`"repositoryId":"${OTHER_REPO.repositoryId}"`)
    );
  });

  it("another repository of the linked repository's owner (same owner id, different repository id): refused", async () => {
    const err = await rejection(decide(await sign(claims(SIBLING_REPO)), LINKED));
    expect(err).toBeInstanceOf(AppBlocksAuthorCredentialRefusal);
    expect((err as Error).message).toBe(ACTIONS_SUBMIT_REPOSITORY_MISMATCH);
  });

  it('the linked repository id under a different OWNER id (a transferred repository): refused', async () => {
    const transferred = { ...LINKED, repositoryOwnerId: '4404404' };
    const err = await rejection(decide(await sign(claims(transferred)), LINKED));
    expect(err).toBeInstanceOf(AppBlocksAuthorCredentialRefusal);
    expect((err as Error).message).toBe(ACTIONS_SUBMIT_REPOSITORY_MISMATCH);
  });

  it('a personal key too narrow to submit apps (UserRead only): refused even from the linked repository', async () => {
    const narrow = { ...PERSONAL_KEY, tokenScope: TokenScope.UserRead };
    const err = await rejection(decide(await sign(claims(LINKED)), LINKED, { credential: narrow }));
    expect(err).toBeInstanceOf(AppBlocksAuthorCredentialRefusal);
    expect((err as Error).message).toBe(ACTIONS_SUBMIT_KEY_SCOPE_REFUSED);
  });

  it('a Full Access key from the linked repository: allowed', async () => {
    const full = { ...PERSONAL_KEY, tokenScope: TokenScope.Full };
    await expect(
      decide(await sign(claims(LINKED)), LINKED, { credential: full })
    ).resolves.toBeTruthy();
  });

  it("a link the app's previous owner made (an ownership transfer): refused as not linked", async () => {
    const err = await rejection(
      decide(await sign(claims(LINKED)), LINKED, { linkedByUserId: PREVIOUS_OWNER_ID })
    );
    expect(err).toBeInstanceOf(AppBlocksAuthorCredentialRefusal);
    expect((err as Error).message).toBe(ACTIONS_SUBMIT_REPOSITORY_NOT_LINKED);
  });

  it('no linked repository: refused, and the verified repository is offered to the owner', async () => {
    const err = await rejection(decide(await sign(claims(LINKED)), null));
    expect(err).toBeInstanceOf(AppBlocksAuthorCredentialRefusal);
    expect((err as Error).message).toBe(ACTIONS_SUBMIT_REPOSITORY_NOT_LINKED);
    expect(redisMock.redis.hSet).toHaveBeenCalledWith(
      `blocks:actions-repository-proposal:${APP_BLOCK_ID}`,
      LINKED.repositoryId,
      expect.stringContaining(`"repositoryOwnerId":"${LINKED.repositoryOwnerId}"`)
    );
  });

  it('an expired token: refused before the link is read', async () => {
    const now = Math.floor(Date.now() / 1000);
    const db = linkDb(LINKED);
    const token = await sign(claims(LINKED), { iat: now - 900, exp: now - 600 });
    const err = await rejection(
      verifyGithubActionsOidcToken(token, { manifestVersion: VERSION }).then((run) =>
        authorizeActionsRunSubmit({ db, ...AUTH_ARGS, run })
      )
    );
    expect(err).toBeInstanceOf(GithubActionsOidcRefusal);
    expect((err as GithubActionsOidcRefusal).reason).toBe('expired');
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });

  it('a token not yet valid (nbf in the future): refused', async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT(claims(LINKED))
      .setProtectedHeader({ alg: 'RS256', kid: KID })
      .setIssuer(GITHUB_ISSUER)
      .setAudience(CIVITAI_AUDIENCE)
      .setIssuedAt(now - 10)
      .setNotBefore(now + 600)
      .setExpirationTime(now + 900)
      .sign(signingKey);
    const err = await rejection(decide(token, LINKED));
    expect(err).toBeInstanceOf(GithubActionsOidcRefusal);
    expect((err as GithubActionsOidcRefusal).reason).toBe('invalid-claims');
  });

  it('a wrong audience: refused', async () => {
    const err = await rejection(
      decide(await sign(claims(LINKED), { aud: 'sts.amazonaws.com' }), LINKED)
    );
    expect(err).toBeInstanceOf(GithubActionsOidcRefusal);
    expect((err as GithubActionsOidcRefusal).reason).toBe('audience');
  });

  it('a wrong issuer: refused', async () => {
    const err = await rejection(
      decide(await sign(claims(LINKED), { iss: 'https://token.example-ci.dev' }), LINKED)
    );
    expect(err).toBeInstanceOf(GithubActionsOidcRefusal);
    expect((err as GithubActionsOidcRefusal).reason).toBe('issuer');
  });

  it('a bad signature (signed by a key not in GitHub’s set, under its key id): refused', async () => {
    const err = await rejection(decide(await sign(claims(LINKED), { key: strangerKey }), LINKED));
    expect(err).toBeInstanceOf(GithubActionsOidcRefusal);
    expect((err as GithubActionsOidcRefusal).reason).toBe('signature');
  });

  it('no token at all: a personal key is refused by the rule, as before', () => {
    expect(appBlocksAuthorCredentialRefusal(PERSONAL_KEY)).toBe(
      APP_BLOCKS_AUTHOR_PERSONAL_KEY_REFUSED
    );
  });
});

describe('the exception unlocks the submit only', () => {
  it('a valid, linked token on a NON-submit author action (tRPC and REST gates): still refused', async () => {
    // A token that would pass the submit…
    await decide(await sign(claims(LINKED)), LINKED);
    // …changes nothing for the other author actions: they judge the credential without a grant.
    expect(() => assertMayAuthorAppBlocks(PERSONAL_KEY)).toThrow(
      APP_BLOCKS_AUTHOR_PERSONAL_KEY_REFUSED
    );
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
    expect(respondUnlessAppBlocksAuthorCredential(res as never, PERSONAL_KEY)).toBe(false);
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('a grant the verifier path did not issue (a copied or hand-built object) is refused', () => {
    const issued = issueActionsSubmitGrant(LINKED, LINKED);
    expect(appBlocksAuthorCredentialRefusal({ ...PERSONAL_KEY, actionsSubmitGrant: issued })).toBe(
      null
    );
    const copied = { run: { ...issued.run }, linked: issued.linked && { ...issued.linked } };
    expect(appBlocksAuthorCredentialRefusal({ ...PERSONAL_KEY, actionsSubmitGrant: copied })).toBe(
      APP_BLOCKS_AUTHOR_PERSONAL_KEY_REFUSED
    );
  });

  it('a grant does not widen any credential other than a personal key', () => {
    const grant = issueActionsSubmitGrant(LINKED, LINKED);
    const otherAppToken = {
      apiKeyId: 77,
      apiKeyType: 'Access' as const,
      subject: { type: 'oauth' as const, id: 'some-other-client' },
      tokenScope: TokenScope.AppBlocksSubmit,
    };
    expect(
      appBlocksAuthorCredentialRefusal({ ...otherAppToken, actionsSubmitGrant: grant })
    ).not.toBeNull();
    const systemKey = {
      apiKeyId: 78,
      apiKeyType: 'System' as const,
      subject: { type: 'apiKey' as const, id: 78 },
      tokenScope: TokenScope.Full,
    };
    expect(
      appBlocksAuthorCredentialRefusal({ ...systemKey, actionsSubmitGrant: grant })
    ).not.toBeNull();
  });

  it('no app yet (a first submit): refused without reading a link or proposing one', async () => {
    const db = linkDb(LINKED);
    const run = await verifyGithubActionsOidcToken(await sign(claims(LINKED)), {
      manifestVersion: VERSION,
    });
    const err = await rejection(
      authorizeActionsRunSubmit({ db, ...AUTH_ARGS, appBlockId: null, run })
    );
    expect(err).toBeInstanceOf(AppBlocksAuthorCredentialRefusal);
    expect((err as Error).message).toBe(ACTIONS_SUBMIT_APP_NOT_CREATED);
    expect(db.$queryRaw).not.toHaveBeenCalled();
    expect(redisMock.redis.hSet).not.toHaveBeenCalled();
  });

  it('the refusal names the case: no app yet vs an existing app with no link (literal messages)', async () => {
    const run = await verifyGithubActionsOidcToken(await sign(claims(LINKED)), {
      manifestVersion: VERSION,
    });
    const newApp = await rejection(
      authorizeActionsRunSubmit({ db: linkDb(null), ...AUTH_ARGS, appBlockId: null, run })
    );
    expect((newApp as Error).message).toBe(
      "This app doesn't exist yet. Submit its first version with `civitai login` or on the website, then link this repository on the app's edit page to submit from GitHub Actions."
    );
    const existingApp = await rejection(
      authorizeActionsRunSubmit({ db: linkDb(null), ...AUTH_ARGS, appBlockId: APP_BLOCK_ID, run })
    );
    expect((existingApp as Error).message).toBe(
      "This app isn't linked to a GitHub repository, so a personal API key can't submit it from GitHub Actions. The app's owner can link this workflow's repository on the app's edit page, then re-run the workflow."
    );
  });

  it('no app yet with a key too narrow to submit apps: the key-scope refusal still wins', async () => {
    const run = await verifyGithubActionsOidcToken(await sign(claims(LINKED)), {
      manifestVersion: VERSION,
    });
    const err = await rejection(
      authorizeActionsRunSubmit({
        db: linkDb(LINKED),
        ...AUTH_ARGS,
        credential: { ...PERSONAL_KEY, tokenScope: TokenScope.UserRead },
        appBlockId: null,
        run,
      })
    );
    expect((err as Error).message).toBe(ACTIONS_SUBMIT_KEY_SCOPE_REFUSED);
  });

  it('the link cannot be read: 503, never an allow', async () => {
    const run = await verifyGithubActionsOidcToken(await sign(claims(LINKED)), {
      manifestVersion: VERSION,
    });
    const db = { $queryRaw: vi.fn(async () => Promise.reject(new Error('connection reset'))) };
    const err = await rejection(authorizeActionsRunSubmit({ db, ...AUTH_ARGS, run }));
    expect(err).toMatchObject({ reason: 'unavailable', status: 503 });
  });

  it('the link columns are missing (migration not applied): refused as unlinked', async () => {
    const run = await verifyGithubActionsOidcToken(await sign(claims(LINKED)), {
      manifestVersion: VERSION,
    });
    const db = {
      $queryRaw: vi.fn(async () =>
        Promise.reject(Object.assign(new Error('column does not exist'), { code: '42703' }))
      ),
    };
    const err = await rejection(authorizeActionsRunSubmit({ db, ...AUTH_ARGS, run }));
    expect((err as Error).message).toBe(ACTIONS_SUBMIT_REPOSITORY_NOT_LINKED);
  });
});
