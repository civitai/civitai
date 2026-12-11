import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';
import {
  ownKeyOrchestratorToken,
  resolveOwnKeyToken,
  type OwnKeyReads,
  type OwnKeyRequest,
} from '~/server/orchestrator/offline-spend-cap';
import { ApiKeyType } from '~/shared/utils/prisma/enums';

const flags = vi.hoisted(() => ({ on: new Set<string>() }));
vi.mock('~/server/flipt/client', async (importOriginal) => {
  const actual = await importOriginal<typeof FliptClient>();
  return { ...actual, isFlipt: async (flag: string) => flags.on.has(flag) };
});

// Which requests reach the orchestrator as their own limited key: an OAuth token whose consent has a
// cap (flag `oauth-offline-grant`), or a personal API key with a Buzz limit used by its
// own user (flag `user-key-buzz-limit-proxy`). Everything else gets null, which leaves
// getOrchestratorToken on the System token. Neither case reads its spend here: the orchestrator holds
// the key to its limit and answers an over-limit call itself.

const USER = 4242;
const LIMIT = [{ type: 'sliding' as const, limit: 500, window: 'day' as const, unit: 1 }];
const BEARER = 'civitai_caller-token-value';

const oauth = {
  subject: { type: 'oauth' as const, id: 'offline-app' },
  apiKeyId: 9,
  apiKeyType: ApiKeyType.Access,
};
const personal = {
  subject: { type: 'apiKey' as const, id: 3 },
  apiKeyId: 3,
  apiKeyType: ApiKeyType.User,
};

function request(over: Partial<OwnKeyRequest> = {}): OwnKeyRequest {
  return {
    userId: USER,
    credential: oauth,
    sessionUserId: USER,
    buzzLimit: LIMIT,
    bearerToken: () => BEARER,
    ...over,
  };
}

function reads(
  over: {
    offlineGrant?: boolean;
    defaultCap?: boolean;
    userKey?: boolean;
  } = {}
) {
  const calls = { offlineGrantFlag: 0, defaultCapFlag: 0, userKeyFlag: 0 };
  const r: OwnKeyReads = {
    offlineGrantFlagOn: async () => {
      calls.offlineGrantFlag++;
      return over.offlineGrant ?? true;
    },
    defaultCapFlagOn: async () => {
      calls.defaultCapFlag++;
      return over.defaultCap ?? true;
    },
    userKeyFlagOn: async () => {
      calls.userKeyFlag++;
      return over.userKey ?? true;
    },
  };
  return { r, calls };
}

describe('an OAuth token with a cap', () => {
  it('is sent as itself, without reading its spend', async () => {
    const { r, calls } = reads();
    await expect(resolveOwnKeyToken(request(), r)).resolves.toBe(BEARER);
    expect(calls).toEqual({ offlineGrantFlag: 1, defaultCapFlag: 0, userKeyFlag: 0 });
  });

  it('is left alone with both OAuth flags off, even with the personal-key flag on', async () => {
    const { r, calls } = reads({ offlineGrant: false, defaultCap: false, userKey: true });
    await expect(resolveOwnKeyToken(request(), r)).resolves.toBeNull();
    expect(calls).toMatchObject({ userKeyFlag: 0 });
  });
});

describe('a personal API key with a Buzz limit', () => {
  it('is sent as itself', async () => {
    const { r, calls } = reads();
    await expect(resolveOwnKeyToken(request({ credential: personal }), r)).resolves.toBe(BEARER);
    expect(calls).toEqual({ offlineGrantFlag: 0, defaultCapFlag: 0, userKeyFlag: 1 });
  });

  it('is left alone with its flag off, even with the offline-grant flag on', async () => {
    const { r } = reads({ userKey: false, offlineGrant: true });
    await expect(resolveOwnKeyToken(request({ credential: personal }), r)).resolves.toBeNull();
  });

  it('is left alone when it is a System key', async () => {
    const { r } = reads();
    const system = { ...personal, apiKeyType: ApiKeyType.System };
    await expect(resolveOwnKeyToken(request({ credential: system }), r)).resolves.toBeNull();
  });
});

describe.each([
  ['an OAuth token', oauth],
  ['a personal key', personal],
])('%s changes nothing, reading no flag, for', (_, credential) => {
  it.each([
    ['no limit (null)', { buzzLimit: null }],
    ['no limit (empty)', { buzzLimit: [] }],
    ['a moderator fetching another user’s token', { sessionUserId: 1 }],
    ['no bearer token on the request', { bearerToken: () => undefined }],
  ])('%s', async (_, over) => {
    const { r, calls } = reads();
    await expect(resolveOwnKeyToken(request({ credential, ...over }), r)).resolves.toBeNull();
    expect(calls).toEqual({ offlineGrantFlag: 0, defaultCapFlag: 0, userKeyFlag: 0 });
  });
});

describe('ownKeyOrchestratorToken reads the request context', () => {
  beforeEach(() => flags.on.clear());
  const req = (buzzLimitSource: 'consent' | 'default') =>
    ({
      headers: { authorization: `Bearer ${BEARER}` },
      context: {
        session: { user: { id: USER } },
        buzzLimit: LIMIT,
        buzzLimitSource,
        ...oauth,
      },
    } as never);

  it('a default-capped OAuth token is forwarded under oauth-default-cap alone', async () => {
    flags.on.add('oauth-default-cap');
    await expect(ownKeyOrchestratorToken(USER, req('default'))).resolves.toBe(BEARER);
  });

  it('control: under oauth-offline-grant alone it is not', async () => {
    flags.on.add('oauth-offline-grant');
    await expect(ownKeyOrchestratorToken(USER, req('default'))).resolves.toBeNull();
  });
});
