import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Coverage for the Phase 3 (git-push self-service) dev-git-access service:
 *   - ensureForgejoIdentity create-path (provisions Forgejo user, mints token,
 *     encrypts + inserts the identity row, returns the decrypted token)
 *   - ensureForgejoIdentity reuse-path (existing row → decrypt + return, with
 *     ZERO Forgejo calls)
 *   - the "Forgejo user exists but no DB row" edge (delete + recreate to get a
 *     known password)
 *   - the encrypt/decrypt round-trip (AES-256-GCM keyed on NEXTAUTH_SECRET)
 *
 * Mocking strategy mirrors the sibling block service tests: vi.hoisted carries
 * the mock surfaces; ~/server/db/client, ~/env/server, and ./forgejo.service
 * are mocked at the module boundary so no Prisma/env/Forgejo is booted.
 */

const { mockDbRead, mockDbWrite, mockForgejo } = vi.hoisted(() => ({
  mockDbRead: {
    appDevForgejoIdentity: { findUnique: vi.fn() },
  },
  mockDbWrite: {
    appDevForgejoIdentity: {
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      delete: vi.fn(),
      deleteMany: vi.fn(),
    },
  },
  mockForgejo: {
    createForgejoUser: vi.fn(),
    mintForgejoUserToken: vi.fn(),
    mintForgejoUserTokenViaMinter: vi.fn(),
    isForgejoTokenMinterConfigured: vi.fn(),
    deleteForgejoUser: vi.fn(),
  },
}));

vi.mock('~/server/db/client', () => ({ dbRead: mockDbRead, dbWrite: mockDbWrite }));
vi.mock('~/env/server', () => ({ env: { NEXTAUTH_SECRET: 'unit-test-secret-key' } }));
vi.mock('../forgejo.service', () => mockForgejo);

beforeEach(() => {
  vi.clearAllMocks();
  // Default: minter NOT configured, so the existing password-path cases below run
  // exactly as before. The minter cases opt in.
  mockForgejo.isForgejoTokenMinterConfigured.mockReturnValue(false);
});

afterEach(() => {
  vi.resetModules();
});

describe('userIdForForgejoUsername', () => {
  it('maps only an exact dev-<digits> handle to a user id', async () => {
    const { userIdForForgejoUsername } = await import('../dev-git-access.service');
    expect(userIdForForgejoUsername('dev-42')).toBe(42);
    expect(userIdForForgejoUsername('civitai-apps')).toBeNull();
    expect(userIdForForgejoUsername(undefined)).toBeNull();
    expect(userIdForForgejoUsername('dev-42x')).toBeNull();
  });
});

describe('encrypt/decrypt round-trip', () => {
  it('round-trips a token through AES-256-GCM', async () => {
    const { __testing } = await import('../dev-git-access.service');
    const secret = 'some-server-secret';
    const token = 'sha1-deadbeefcafebabe1234567890';
    const packed = __testing.encryptToken(token, secret);

    // Self-describing iv:tag:ciphertext format; not plaintext.
    expect(packed.split(':')).toHaveLength(3);
    expect(packed).not.toContain(token);

    expect(__testing.decryptToken(packed, secret)).toBe(token);
  });

  it('fails decryption with the wrong secret (GCM auth tag)', async () => {
    const { __testing } = await import('../dev-git-access.service');
    const packed = __testing.encryptToken('tok', 'right-secret');
    expect(() => __testing.decryptToken(packed, 'wrong-secret')).toThrow();
  });

  it('throws on a malformed packed string', async () => {
    const { __testing } = await import('../dev-git-access.service');
    expect(() => __testing.decryptToken('not-packed', 'secret')).toThrow(/malformed/);
  });
});

describe('ensureForgejoIdentity — reuse-path', () => {
  it('returns the decrypted stored token without any Forgejo calls', async () => {
    const mod = await import('../dev-git-access.service');
    // Pre-encrypt a token the same way the service would, so the stored row is
    // realistic.
    const encrypted = mod.__testing.encryptToken('stored-token-sha1', 'unit-test-secret-key');
    mockDbRead.appDevForgejoIdentity.findUnique.mockResolvedValue({
      forgejoUsername: 'dev-7',
      forgejoTokenEncrypted: encrypted,
    });

    const res = await mod.ensureForgejoIdentity(7);
    expect(res).toEqual({ forgejoUsername: 'dev-7', token: 'stored-token-sha1' });

    // No provisioning happened.
    expect(mockForgejo.createForgejoUser).not.toHaveBeenCalled();
    expect(mockForgejo.mintForgejoUserToken).not.toHaveBeenCalled();
    expect(mockDbWrite.appDevForgejoIdentity.create).not.toHaveBeenCalled();
  });
});

describe('ensureForgejoIdentity — owner (provisioning) path', () => {
  it('claims a placeholder row, provisions the user, mints a write:repository token, UPDATEs the row with the encrypted token, returns', async () => {
    const mod = await import('../dev-git-access.service');
    mockDbRead.appDevForgejoIdentity.findUnique.mockResolvedValue(null); // fast-path miss
    mockDbWrite.appDevForgejoIdentity.create.mockResolvedValue({}); // claim wins
    mockForgejo.createForgejoUser.mockResolvedValue({
      user: { id: 100, username: 'dev-42' },
      password: 'fresh-password-1234567890abcdef',
      created: true,
    });
    mockForgejo.mintForgejoUserToken.mockResolvedValue('minted-token-sha1');
    mockDbWrite.appDevForgejoIdentity.updateMany.mockResolvedValue({ count: 1 }); // fill wins

    const res = await mod.ensureForgejoIdentity(42);
    expect(res).toEqual({ forgejoUsername: 'dev-42', token: 'minted-token-sha1' });

    // CLAIM: placeholder row with an EMPTY token, on the dev-<id> handle.
    expect(mockDbWrite.appDevForgejoIdentity.create).toHaveBeenCalledTimes(1);
    const claim = mockDbWrite.appDevForgejoIdentity.create.mock.calls[0][0].data;
    expect(claim).toMatchObject({
      userId: 42,
      forgejoUsername: 'dev-42',
      forgejoTokenEncrypted: '',
    });

    expect(mockForgejo.createForgejoUser).toHaveBeenCalledWith({
      username: 'dev-42',
      email: 'dev-42@apps.civitai.invalid',
    });
    expect(mockForgejo.mintForgejoUserToken).toHaveBeenCalledWith(
      expect.objectContaining({
        username: 'dev-42',
        password: 'fresh-password-1234567890abcdef',
        scopes: ['write:repository'],
      })
    );

    // FILL: conditional updateMany guarded on the STILL-empty token (so a
    // concurrent reclaimer's good token can't be overwritten), storing the
    // ENCRYPTED token (not plaintext). Only the fill ran (no reclaim here).
    expect(mockDbWrite.appDevForgejoIdentity.updateMany).toHaveBeenCalledTimes(1);
    const fill = mockDbWrite.appDevForgejoIdentity.updateMany.mock.calls[0][0];
    expect(fill.where).toEqual({ userId: 42, forgejoTokenEncrypted: '' });
    expect(fill.data.forgejoTokenEncrypted).not.toContain('minted-token-sha1');
    expect(
      mod.__testing.decryptToken(fill.data.forgejoTokenEncrypted, 'unit-test-secret-key')
    ).toBe('minted-token-sha1');

    expect(mockForgejo.deleteForgejoUser).not.toHaveBeenCalled();
    expect(mockDbWrite.appDevForgejoIdentity.deleteMany).not.toHaveBeenCalled();
  });

  it('true-orphan edge (we hold the claim, Forgejo user exists) — deletes + recreates for a known password', async () => {
    const mod = await import('../dev-git-access.service');
    mockDbRead.appDevForgejoIdentity.findUnique.mockResolvedValue(null);
    mockDbWrite.appDevForgejoIdentity.create.mockResolvedValue({});
    mockForgejo.createForgejoUser
      .mockResolvedValueOnce({ user: { id: 1, username: 'dev-9' }, password: null, created: false })
      .mockResolvedValueOnce({
        user: { id: 2, username: 'dev-9' },
        password: 'recreated-pw-abcdef1234567890',
        created: true,
      });
    mockForgejo.mintForgejoUserToken.mockResolvedValue('recreated-token-sha1');
    mockDbWrite.appDevForgejoIdentity.updateMany.mockResolvedValue({ count: 1 });

    const res = await mod.ensureForgejoIdentity(9);
    expect(res.token).toBe('recreated-token-sha1');
    expect(mockForgejo.deleteForgejoUser).toHaveBeenCalledWith('dev-9');
    expect(mockForgejo.createForgejoUser).toHaveBeenCalledTimes(2);
    expect(mockDbWrite.appDevForgejoIdentity.updateMany).toHaveBeenCalledTimes(1);
  });

  it('rolls back the claim row if provisioning throws (so a retry can re-provision)', async () => {
    const mod = await import('../dev-git-access.service');
    mockDbRead.appDevForgejoIdentity.findUnique.mockResolvedValue(null);
    mockDbWrite.appDevForgejoIdentity.create.mockResolvedValue({});
    mockForgejo.createForgejoUser.mockResolvedValue({
      user: { id: 3, username: 'dev-3' },
      password: 'pw-xxxxxxxxxxxxxxxxxxxxxxxx',
      created: true,
    });
    mockForgejo.mintForgejoUserToken.mockRejectedValue(new Error('forgejo down'));
    mockDbWrite.appDevForgejoIdentity.deleteMany.mockResolvedValue({ count: 1 });

    await expect(mod.ensureForgejoIdentity(3)).rejects.toThrow(/forgejo down/);
    // Roll back ONLY a still-empty claim (deleteMany guarded on the empty token)
    // so a concurrent reclaimer's filled row is never nuked.
    expect(mockDbWrite.appDevForgejoIdentity.deleteMany).toHaveBeenCalledWith({
      where: { userId: 3, forgejoTokenEncrypted: '' },
    });
  });
});

describe('ensureForgejoIdentity — recovers from an abandoned (wedged) claim', () => {
  it('reclaims a stale empty-token row (owner died mid-provision) and provisions it itself', async () => {
    const mod = await import('../dev-git-access.service');
    const staleCreatedAt = new Date(Date.now() - 120_000); // 2 min old → past the 60s stale threshold
    mockDbRead.appDevForgejoIdentity.findUnique
      .mockResolvedValueOnce(null) // fast-path miss
      .mockResolvedValue({
        forgejoUsername: 'dev-8',
        forgejoTokenEncrypted: '', // abandoned: claimed but never filled
        createdAt: staleCreatedAt,
      });
    // We lose the fresh claim (the dead owner's row already occupies the PK)...
    mockDbWrite.appDevForgejoIdentity.create.mockRejectedValue({ code: 'P2002' });
    // ...but we atomically reclaim the stale row and become the owner.
    mockDbWrite.appDevForgejoIdentity.updateMany.mockResolvedValue({ count: 1 });
    mockForgejo.createForgejoUser.mockResolvedValue({
      user: { id: 8, username: 'dev-8' },
      password: 'pw-reclaim-1234567890abcdef',
      created: true,
    });
    mockForgejo.mintForgejoUserToken.mockResolvedValue('reclaimed-token-sha1');

    const res = await mod.ensureForgejoIdentity(8);
    expect(res).toEqual({ forgejoUsername: 'dev-8', token: 'reclaimed-token-sha1' });
    // Two updateMany calls: [0] the RANGE-guarded reclaim (empty token +
    // createdAt older than the stale threshold — not exact equality, since
    // timestamptz µs ≠ JS-Date ms), [1] the conditional fill.
    expect(mockDbWrite.appDevForgejoIdentity.updateMany).toHaveBeenCalledTimes(2);
    const reclaimWhere = mockDbWrite.appDevForgejoIdentity.updateMany.mock.calls[0][0].where;
    expect(reclaimWhere).toMatchObject({ userId: 8, forgejoTokenEncrypted: '' });
    expect(reclaimWhere.createdAt.lt).toBeInstanceOf(Date);
    const fillWhere = mockDbWrite.appDevForgejoIdentity.updateMany.mock.calls[1][0].where;
    expect(fillWhere).toEqual({ userId: 8, forgejoTokenEncrypted: '' });
    expect(mockForgejo.mintForgejoUserToken).toHaveBeenCalled();
  });
});

describe('ensureForgejoIdentity — concurrent non-owner waits for the owner', () => {
  it('on a P2002 claim race, waits for the owner to land the token and returns it (no Forgejo calls of its own)', async () => {
    const mod = await import('../dev-git-access.service');
    const winnerEncrypted = mod.__testing.encryptToken('winner-token', 'unit-test-secret-key');
    // fast-path miss, then the wait-loop sees the owner's completed row.
    mockDbRead.appDevForgejoIdentity.findUnique
      .mockResolvedValueOnce(null) // fast path
      .mockResolvedValue({ forgejoUsername: 'dev-5', forgejoTokenEncrypted: winnerEncrypted }); // wait loop
    mockDbWrite.appDevForgejoIdentity.create.mockRejectedValue({ code: 'P2002' }); // lost the claim

    const res = await mod.ensureForgejoIdentity(5);
    expect(res).toEqual({ forgejoUsername: 'dev-5', token: 'winner-token' });
    // Non-owner does NO provisioning of its own.
    expect(mockForgejo.createForgejoUser).not.toHaveBeenCalled();
    expect(mockForgejo.mintForgejoUserToken).not.toHaveBeenCalled();
  });
});

describe('ensureForgejoIdentity — token path selection', () => {
  function primeOwner(userId: number) {
    mockDbRead.appDevForgejoIdentity.findUnique.mockResolvedValue(null); // fast-path miss
    mockDbWrite.appDevForgejoIdentity.create.mockResolvedValue({}); // claim wins
    mockDbWrite.appDevForgejoIdentity.updateMany.mockResolvedValue({ count: 1 }); // fill wins
    mockForgejo.createForgejoUser.mockResolvedValue({
      user: { id: userId, username: `dev-${userId}` },
      password: 'creation-pw-0123456789',
      created: true,
    });
    mockForgejo.mintForgejoUserToken.mockResolvedValue('password-path-token-77aa');
    mockForgejo.mintForgejoUserTokenViaMinter.mockResolvedValue('minter-path-token-33bb');
  }

  it('minter configured: mints through the minter with no password, never via Basic auth', async () => {
    const mod = await import('../dev-git-access.service');
    primeOwner(42);
    mockForgejo.isForgejoTokenMinterConfigured.mockReturnValue(true);

    const res = await mod.ensureForgejoIdentity(42);
    expect(res).toEqual({ forgejoUsername: 'dev-42', token: 'minter-path-token-33bb' });

    expect(mockForgejo.mintForgejoUserToken).not.toHaveBeenCalled();
    expect(mockForgejo.mintForgejoUserTokenViaMinter).toHaveBeenCalledTimes(1);
    // Exactly the contract body: same token name + scopes as the password path, no password.
    expect(mockForgejo.mintForgejoUserTokenViaMinter.mock.calls[0][0]).toEqual({
      username: 'dev-42',
      name: 'civitai-git-push',
      scopes: ['write:repository'],
    });
    const fill = mockDbWrite.appDevForgejoIdentity.updateMany.mock.calls[0][0];
    expect(
      mod.__testing.decryptToken(fill.data.forgejoTokenEncrypted, 'unit-test-secret-key')
    ).toBe('minter-path-token-33bb');
  });

  it('minter NOT configured: mints via the password path, never calls the minter', async () => {
    const mod = await import('../dev-git-access.service');
    primeOwner(43);
    mockForgejo.isForgejoTokenMinterConfigured.mockReturnValue(false);

    const res = await mod.ensureForgejoIdentity(43);
    expect(res).toEqual({ forgejoUsername: 'dev-43', token: 'password-path-token-77aa' });
    expect(mockForgejo.mintForgejoUserTokenViaMinter).not.toHaveBeenCalled();
    expect(mockForgejo.mintForgejoUserToken).toHaveBeenCalledWith({
      username: 'dev-43',
      password: 'creation-pw-0123456789',
      name: 'civitai-git-push',
      scopes: ['write:repository'],
    });
  });

  it('minter configured: an orphan recreated WITHOUT a known password still provisions', async () => {
    const mod = await import('../dev-git-access.service');
    primeOwner(44);
    mockForgejo.isForgejoTokenMinterConfigured.mockReturnValue(true);
    mockForgejo.createForgejoUser
      .mockReset()
      .mockResolvedValueOnce({
        user: { id: 1, username: 'dev-44' },
        password: null,
        created: false,
      })
      .mockResolvedValueOnce({
        user: { id: 2, username: 'dev-44' },
        password: null,
        created: true,
      });

    const res = await mod.ensureForgejoIdentity(44);
    expect(res.token).toBe('minter-path-token-33bb');
    // The orphan is still recreated (clears any tokens it holds).
    expect(mockForgejo.deleteForgejoUser).toHaveBeenCalledWith('dev-44');
    expect(mockForgejo.createForgejoUser).toHaveBeenCalledTimes(2);
  });

  it('minter NOT configured: an orphan recreated without a password still fails as before', async () => {
    const mod = await import('../dev-git-access.service');
    primeOwner(45);
    mockForgejo.isForgejoTokenMinterConfigured.mockReturnValue(false);
    mockForgejo.createForgejoUser
      .mockReset()
      .mockResolvedValueOnce({
        user: { id: 1, username: 'dev-45' },
        password: null,
        created: false,
      })
      .mockResolvedValueOnce({
        user: { id: 2, username: 'dev-45' },
        password: null,
        created: true,
      });
    mockDbWrite.appDevForgejoIdentity.deleteMany.mockResolvedValue({ count: 1 });

    await expect(mod.ensureForgejoIdentity(45)).rejects.toThrow(/known password/);
    expect(mockForgejo.mintForgejoUserToken).not.toHaveBeenCalled();
  });

  it('minter configured: a minter failure rolls back the claim and reaches the caller', async () => {
    const mod = await import('../dev-git-access.service');
    primeOwner(46);
    mockForgejo.isForgejoTokenMinterConfigured.mockReturnValue(true);
    mockForgejo.mintForgejoUserTokenViaMinter.mockRejectedValue(
      new Error('Forgejo token minter 401 Unauthorized: ')
    );
    mockDbWrite.appDevForgejoIdentity.deleteMany.mockResolvedValue({ count: 1 });

    await expect(mod.ensureForgejoIdentity(46)).rejects.toThrow(/minter 401/);
    expect(mockDbWrite.appDevForgejoIdentity.deleteMany).toHaveBeenCalledWith({
      where: { userId: 46, forgejoTokenEncrypted: '' },
    });
    expect(mockDbWrite.appDevForgejoIdentity.updateMany).not.toHaveBeenCalled();
  });
});
