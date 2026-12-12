import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Cookies } from '@sveltejs/kit';

// An account pick on the hub chooser is handed to /authorize as a pending record bound to the client it was
// picked for and the hub session that picked it. A pick that cannot be recorded is refused, never turned into
// a code for the session's own account.

const store = new Map<string, string>();
const sys = {
  set: vi.fn(async (key: string, value: string) => void store.set(key, value)),
  get: vi.fn(async (key: string) => store.get(key) ?? null),
  del: vi.fn(async (key: string) => void store.delete(key)),
};
const getSysRedis = vi.fn((): typeof sys | null => sys);
vi.mock('../../redis', () => ({
  getSysRedis: () => getSysRedis(),
  // The claim script: swap the record for the spent marker only if it still holds what the caller read.
  evalSys: async (_script: string, keys: string[], args: string[]) => {
    if (store.get(keys[0]) !== args[0]) return 0;
    store.set(keys[0], args[1]);
    return 1;
  },
}));
const isRevoked = vi.fn(async (_claims: unknown) => false);
vi.mock('../registry', () => ({ sessions: { isRevoked: (c: unknown) => isRevoked(c) } }));

import { consumePendingAuthz, issueChooserAuthz } from '../pending-authz';
import { markUnconfirmedSession } from '../unconfirmed-session';

const HUB_SESSION = {
  sub: '100',
  jti: 'hub-jti',
  sid: 'family-a',
  signedAt: 1_700_000_000_000,
  iat0: 1_690_000_000_000,
};
const PICK = { userId: 200, clientId: 'moderator', principal: 100, session: HUB_SESSION };

async function chooserCount(outcome: string): Promise<number> {
  const { register } = await import('../../metrics');
  const metric = await register.getSingleMetric('hub_account_chooser_total')?.get();
  return metric?.values.find((v) => v.labels.outcome === outcome)?.value ?? 0;
}

function makeCookies(): Cookies & { _store: Map<string, string> } {
  const jar = new Map<string, string>();
  return {
    _store: jar,
    set: vi.fn((name: string, value: string) => void jar.set(name, value)),
    get: (name: string) => jar.get(name),
    getAll: () => [...jar].map(([name, value]) => ({ name, value })),
    delete: vi.fn((name: string) => void jar.delete(name)),
    serialize: (name: string, value: string) => `${name}=${value}`,
  };
}

beforeEach(() => {
  store.clear();
  vi.clearAllMocks();
  getSysRedis.mockReturnValue(sys);
  isRevoked.mockResolvedValue(false);
});

describe('issueChooserAuthz', () => {
  it('records the pick with its client, issuing session, family and sign-in time', async () => {
    const cookies = makeCookies();
    expect(await issueChooserAuthz(cookies, PICK)).toBe(true);

    const [id] = [...cookies._store.values()];
    const record = JSON.parse([...store.entries()].find(([k]) => k.endsWith(`:${id}`))![1]);
    expect(record).toEqual({
      userId: 200,
      clientId: 'moderator',
      principal: 100,
      issuer: { jti: 'hub-jti', sub: '100', sid: 'family-a', signedAt: 1_700_000_000_000 },
      family: 'family-a',
      iat0: 1_690_000_000_000,
    });
  });

  it('refuses the pick and sets no cookie when the store write fails', async () => {
    sys.set.mockRejectedValueOnce(new Error('store down'));
    const cookies = makeCookies();
    expect(await issueChooserAuthz(cookies, PICK)).toBe(false);
    expect(cookies._store.size).toBe(0);
  });

  it('refuses the pick when there is no store', async () => {
    getSysRedis.mockReturnValue(null);
    const cookies = makeCookies();
    expect(await issueChooserAuthz(cookies, PICK)).toBe(false);
    expect(cookies._store.size).toBe(0);
  });
});

describe('spending a pick at /authorize', () => {
  const CALLBACK = 'https://moderator.civitai.com/api/auth/callback';
  // The request presenting the pick: the same hub session, re-verified on this request.
  const presenting = (
    over: Partial<{ clientId: string; principal: number; session: object }> = {}
  ) => ({
    clientId: 'moderator',
    principal: 100,
    session: { ...HUB_SESSION },
    ...over,
  });
  const picked = async () => {
    const cookies = makeCookies();
    await issueChooserAuthz(cookies, PICK);
    return cookies;
  };

  it('yields the picked account with the picking session family and sign-in time', async () => {
    const cookies = await picked();
    expect(await consumePendingAuthz(cookies, CALLBACK, presenting())).toEqual({
      status: 'matched',
      userId: 200,
      lineage: { family: 'family-a', iat0: 1_690_000_000_000 },
    });
  });

  it('is spent once: presenting it again is refused', async () => {
    const cookies = await picked();
    const [id] = [...cookies._store.entries()];
    await consumePendingAuthz(cookies, CALLBACK, presenting());
    cookies._store.set(id[0], id[1]); // a replay of the same cookie
    const [spent, absent] = [await chooserCount('spent'), await chooserCount('absent')];
    expect(await consumePendingAuthz(cookies, CALLBACK, presenting())).toEqual({
      status: 'refused',
    });
    // Refused as already spent, not by reading the spent marker back as a corrupt pick.
    expect(await chooserCount('spent')).toBe(spent + 1);
    expect(await chooserCount('absent')).toBe(absent);
  });

  it('is not spent by another client, which gets no account from it', async () => {
    const cookies = await picked();
    expect(
      await consumePendingAuthz(cookies, CALLBACK, presenting({ clientId: 'creator-studio' }))
    ).toEqual({ status: 'none' });
    // Still there for the client it was picked for.
    expect((await consumePendingAuthz(cookies, CALLBACK, presenting())).status).toBe('matched');
  });

  it('is not spent by a sign-in hand-off that carries no client', async () => {
    const cookies = await picked();
    expect(await consumePendingAuthz(cookies, CALLBACK)).toEqual({ status: 'none' });
  });

  it.each([
    [
      'a session the store could not confirm',
      () => {
        const session = { ...HUB_SESSION };
        markUnconfirmedSession(session);
        return presenting({ session });
      },
    ],
    ['another principal', () => presenting({ principal: 101 })],
    ['another session family', () => presenting({ session: { ...HUB_SESSION, sid: 'family-b' } })],
  ])('is refused when presented by %s', async (_, ctx) => {
    const cookies = await picked();
    expect(await consumePendingAuthz(cookies, CALLBACK, ctx() as never)).toEqual({
      status: 'refused',
    });
  });

  it('is refused during view-as for the viewed account, and kept for the moderator’s own', async () => {
    const viewing = { ...HUB_SESSION, sub: '555', impersonatedBy: 100 };
    const pickFor = async (userId: number) => {
      const cookies = makeCookies();
      await issueChooserAuthz(cookies, { ...PICK, userId, session: viewing as never });
      return consumePendingAuthz(cookies, CALLBACK, presenting({ session: viewing }) as never);
    };
    expect(await pickFor(555)).toEqual({ status: 'refused' });
    expect(await pickFor(200)).toMatchObject({ status: 'matched', userId: 200 });
  });

  it('is refused when the picking session has since been signed out', async () => {
    const cookies = await picked();
    isRevoked.mockResolvedValue(true);
    expect(await consumePendingAuthz(cookies, CALLBACK, presenting())).toEqual({
      status: 'refused',
    });
    expect(isRevoked).toHaveBeenCalledWith(expect.objectContaining({ jti: 'hub-jti' }));
  });

  it('is refused when the sign-out check cannot be read', async () => {
    const cookies = await picked();
    isRevoked.mockRejectedValue(new Error('store down'));
    expect(await consumePendingAuthz(cookies, CALLBACK, presenting())).toEqual({
      status: 'refused',
    });
  });
});
