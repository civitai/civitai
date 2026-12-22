import { createHash } from 'crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { REDIS_SYS_KEYS } from '@civitai/redis';
import { makeSysRedis, type SysRedisFake } from '../../../../test/sys-redis.fake';

// No session is minted, re-signed or copied to the host-only slot from claims the verifier accepted without
// reading the session store: the caller gets a retryable 503 (or, on the page path, no copy), and the same
// claims once confirmed mint as before.

const h = vi.hoisted(() => {
  // Secure cookie naming, so the host-only and shared slots have different names.
  process.env.AUTH_JWT_ISSUER = 'https://auth.civitai.com';
  return {
    sys: undefined as unknown as SysRedisFake,
    minted: [] as Record<string, unknown>[],
    live: {} as unknown,
    shared: {} as unknown,
    lookup: vi.fn(async (id: number): Promise<unknown> => ({ id })),
  };
});

// No user rows: the account checks at each mint pass, as for an ordinary account.
vi.mock('$lib/server/db/db', async () => ({
  db: (await import('../../../../test/kysely-fake')).createKyselyFake({}),
}));
vi.mock('@civitai/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof CivitaiAuth>()),
  isSecureCookie: () => true,
  maybeCreateSessionSigner: () => ({
    maxAge: 30 * 24 * 60 * 60,
    mintSessionToken: async (payload: Record<string, unknown>) => {
      h.minted.push(payload);
      return 'minted-token';
    },
  }),
}));
vi.mock('$lib/server/redis', () => ({
  getSysRedis: () => h.sys,
  getRedis: () => null,
  evalSys: (script: string, keys: string[], args: string[]) =>
    h.sys.eval(script, { keys, arguments: args }),
}));
vi.mock('$lib/server/auth/verifier', () => ({
  verifier: { verifyToken: async () => h.live },
  signatureVerifier: { verifyToken: async () => h.shared },
}));
vi.mock('$lib/server/auth/session-producer', () => ({
  getOrProduceSessionUser: h.lookup,
}));

import type * as CivitaiAuth from '@civitai/auth';
import type { SessionClaims } from '@civitai/auth';
import { mintSession, reissueSession } from '../session';
import { preUpgradeHubSession, upgradeHubSession } from '../legacy-upgrade';
import { markUnconfirmedSession } from '../unconfirmed-session';
import { SessionUserMismatchError } from '../session-user-check';

const claims = (): SessionClaims =>
  ({ sub: '7', jti: 'j1', sid: 'family-a', iat0: Date.now(), signedAt: Date.now() } as never);
const unconfirmed = () => {
  const c = claims();
  markUnconfirmedSession(c);
  return c;
};
const statusOf = (p: Promise<unknown>) =>
  p.then(
    () => 200,
    (e: { status?: number }) => e.status
  );
const cookies = () =>
  ({ get: () => undefined, set: vi.fn(), delete: vi.fn(), getAll: () => [] } as never);

beforeEach(() => {
  h.sys ??= makeSysRedis();
  h.sys.reset();
  h.minted = [];
});

describe('mintSession', () => {
  it('answers 503 for a parent accepted without reading the session store', async () => {
    expect(await statusOf(mintSession({ id: 7 } as never, 7, { parent: unconfirmed() }))).toBe(503);
    expect(h.minted).toHaveLength(0);
  });

  it('mints from the same parent once confirmed', async () => {
    expect(await statusOf(mintSession({ id: 7 } as never, 7, { parent: claims() }))).toBe(200);
    expect(h.minted).toHaveLength(1);
  });
});

describe('reissueSession', () => {
  it('answers 503 for claims accepted without reading the session store', async () => {
    expect(await statusOf(reissueSession(unconfirmed(), 7, 'j1'))).toBe(503);
    expect(h.minted).toHaveLength(0);
  });

  it('re-signs the same claims once confirmed', async () => {
    expect(await statusOf(reissueSession(claims(), 7, 'j1'))).toBe(200);
    expect(h.minted).toHaveLength(1);
  });
});

describe('preUpgradeHubSession (/authorize)', () => {
  it('answers 503 for a session accepted without reading the session store', async () => {
    expect(await statusOf(preUpgradeHubSession(cookies(), unconfirmed(), { id: 7 } as never))).toBe(
      503
    );
    expect(h.minted).toHaveLength(0);
  });

  it('copies the same session once confirmed', async () => {
    expect(await statusOf(preUpgradeHubSession(cookies(), claims(), { id: 7 } as never))).toBe(200);
    expect(h.minted).toHaveLength(1);
  });
});

describe('upgradeHubSession (every page request)', () => {
  beforeEach(() => {
    h.shared = claims();
  });

  it('copies nothing for a session accepted without reading the session store', async () => {
    h.live = unconfirmed();
    expect(await upgradeHubSession(cookies(), 'shared-token')).toBeNull();
    expect(h.minted).toHaveLength(0);
  });

  it('copies the same session once confirmed', async () => {
    h.live = claims();
    expect(await upgradeHubSession(cookies(), 'shared-token')).toBe('minted-token');
    expect(h.minted).toHaveLength(1);
  });

  it('throws and copies nothing when the lookup refuses the record', async () => {
    h.live = claims();
    h.lookup.mockRejectedValueOnce(new SessionUserMismatchError());
    await expect(upgradeHubSession(cookies(), 'shared-token')).rejects.toBeInstanceOf(
      SessionUserMismatchError
    );
    expect(h.minted).toHaveLength(0);
  });

  describe('with a copy already stored for the shared token', () => {
    const store = (claims: Record<string, unknown>) =>
      h.sys.strings.set(
        `${REDIS_SYS_KEYS.SESSION.HUB_UPGRADE}:${createHash('sha256')
          .update('j1')
          .digest('base64url')}`,
        JSON.stringify({ jti: 'stored-copy', claims })
      );
    beforeEach(() => {
      h.live = claims();
    });

    it('signs the stored copy made for the same id and family', async () => {
      const stored = { sub: '7', signedAt: 123, iat0: 1, sid: 'family-a' };
      store(stored);
      expect(await upgradeHubSession(cookies(), 'shared-token')).toBe('minted-token');
      expect(h.minted).toEqual([stored]);
    });

    it('does not sign a stored copy made for another id', async () => {
      store({ sub: '8', signedAt: 123, iat0: 1, sid: 'family-a' });
      await upgradeHubSession(cookies(), 'shared-token');
      expect(h.minted).toEqual([expect.objectContaining({ sub: '7', sid: 'family-a' })]);
    });

    it('does not sign a stored copy made for another family of the same id', async () => {
      store({ sub: '7', signedAt: 123, iat0: 1, sid: 'family-b' });
      await upgradeHubSession(cookies(), 'shared-token');
      expect(h.minted).toEqual([expect.objectContaining({ sub: '7', sid: 'family-a' })]);
    });
  });
});

describe('mintSession for a record that is not the id asked for', () => {
  it('signs nothing and throws', async () => {
    await expect(mintSession({ id: 8 } as never, 7, { parent: claims() })).rejects.toMatchObject({
      name: 'SessionUserMismatchError',
    });
    expect(h.minted).toEqual([]);
  });

  it('signs nothing for a record with no id', async () => {
    await expect(mintSession({} as never, 7, { parent: claims() })).rejects.toMatchObject({
      name: 'SessionUserMismatchError',
    });
    expect(h.minted).toEqual([]);
  });

  it('mints for a record whose id is the same number written as a string', async () => {
    expect(await statusOf(mintSession({ id: '7' } as never, 7, { parent: claims() }))).toBe(200);
    expect(h.minted).toHaveLength(1);
  });
});
