import { describe, it, expect } from 'vitest';
import {
  ALL_SCOPES,
  TokenScope,
  tokenScopeLabel,
  SCOPE_JUSTIFICATION_MAX_LENGTH,
  SENSITIVE_TOKEN_SCOPES,
  isSensitiveTokenScope,
  tokenScopeMaskToList,
  tokenScopeKeyByBit,
  connectScopesSubsetOfCeiling,
  validateConnectScopeJustifications,
} from '../token-scope';

describe('tokenScopeKeyByBit', () => {
  it('maps a single bit to its enum-key', () => {
    expect(tokenScopeKeyByBit(TokenScope.ModelsRead)).toBe('ModelsRead');
    expect(tokenScopeKeyByBit(TokenScope.UserRead)).toBe('UserRead');
    expect(tokenScopeKeyByBit(TokenScope.AppBlocksDevTunnel)).toBe('AppBlocksDevTunnel');
    expect(tokenScopeKeyByBit(TokenScope.LinkConnect)).toBe('LinkConnect');
  });

  it('returns undefined for an unknown / non-single bit', () => {
    expect(tokenScopeKeyByBit(0n)).toBeUndefined(); // None sentinel
    expect(tokenScopeKeyByBit(TokenScope.Full)).toBeUndefined(); // aggregate, not a single bit
    expect(tokenScopeKeyByBit(2n ** 37n)).toBeUndefined(); // undefined bit
    expect(tokenScopeKeyByBit(2n ** 31n)).toBe('AppsRead');
    expect(tokenScopeKeyByBit(2n ** 32n)).toBe('AppDataRead');
    expect(tokenScopeKeyByBit(2n ** 33n)).toBe('RunnerMint');
    expect(tokenScopeKeyByBit(2n ** 35n)).toBe('BlockDelegate');
    expect(tokenScopeKeyByBit(TokenScope.UserRead | TokenScope.ModelsRead)).toBeUndefined(); // multi-bit
  });
});

describe('tokenScopeMaskToList', () => {
  it('empty mask (0) yields no scopes', () => {
    expect(tokenScopeMaskToList(0n)).toEqual([]);
  });

  it('single-bit mask yields that scope with bit/key/label', () => {
    expect(tokenScopeMaskToList(TokenScope.ModelsRead)).toEqual([
      {
        bit: TokenScope.ModelsRead,
        key: 'ModelsRead',
        label: tokenScopeLabel(TokenScope.ModelsRead),
      },
    ]);
  });

  it('decodes OAuth scope bits above the legacy 32-bit range', () => {
    expect(tokenScopeMaskToList(75161927681n).map((s) => s.key)).toEqual([
      'UserRead',
      'AppsRead',
      'AppDataRead',
      'CreatorReactionsRead',
    ]);
  });

  it('multi-bit mask yields every set scope, sorted by bit ascending', () => {
    const mask = TokenScope.MediaWrite | TokenScope.UserRead | TokenScope.ModelsRead;
    const list = tokenScopeMaskToList(mask);
    expect(list.map((s) => s.key)).toEqual(['UserRead', 'ModelsRead', 'MediaWrite']);
    for (const s of list) {
      expect(tokenScopeKeyByBit(s.bit)).toBe(s.key);
      expect(s.label).toBe(tokenScopeLabel(s.bit));
    }
  });

  it('ignores bits not set in the mask (aggregate Full stays fully expanded)', () => {
    const list = tokenScopeMaskToList(TokenScope.Full);
    // Full is the OR of bits 0..24 → 25 single-bit scopes, none of them the two
    // opt-in bits (AppBlocksSubmit / AppBlocksDevTunnel) which are excluded.
    expect(list).toHaveLength(25);
    expect(list.some((s) => s.key === 'AppBlocksSubmit')).toBe(false);
    expect(list.some((s) => s.key === 'AppBlocksDevTunnel')).toBe(false);
  });
});

describe('connectScopesSubsetOfCeiling', () => {
  it('true when requested is a subset of the ceiling', () => {
    const ceiling = TokenScope.UserRead | TokenScope.ModelsRead | TokenScope.MediaRead;
    expect(connectScopesSubsetOfCeiling(0n, ceiling)).toBe(true);
    expect(connectScopesSubsetOfCeiling(TokenScope.ModelsRead, ceiling)).toBe(true);
    expect(connectScopesSubsetOfCeiling(ceiling, ceiling)).toBe(true);
  });

  it('false when requested carries a bit outside the ceiling', () => {
    const ceiling = TokenScope.UserRead | TokenScope.ModelsRead;
    expect(
      connectScopesSubsetOfCeiling(TokenScope.ModelsRead | TokenScope.ModelsWrite, ceiling)
    ).toBe(false);
    expect(connectScopesSubsetOfCeiling(TokenScope.MediaDelete, ceiling)).toBe(false);
  });
});

describe('validateConnectScopeJustifications', () => {
  const requested = TokenScope.ModelsRead | TokenScope.MediaWrite;

  it('no errors when every key is a requested scope with a non-empty ≤500 value', () => {
    expect(
      validateConnectScopeJustifications(requested, {
        ModelsRead: 'We read models to render the gallery.',
        MediaWrite: 'We publish generated images on the user behalf.',
      })
    ).toEqual([]);
  });

  it('empty justifications ({}) is valid', () => {
    expect(validateConnectScopeJustifications(requested, {})).toEqual([]);
  });

  it('rejects an unknown / invalid scope key', () => {
    const errors = validateConnectScopeJustifications(requested, {
      NotAScope: 'x',
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('NotAScope');
    expect(errors[0]).toContain('not a valid scope');
  });

  it('rejects an aggregate/sentinel key (Full / None)', () => {
    expect(validateConnectScopeJustifications(requested, { Full: 'x' })).toEqual([
      'scopeJustifications references "Full" which is not a valid scope',
    ]);
    expect(validateConnectScopeJustifications(requested, { None: 'x' })).toEqual([
      'scopeJustifications references "None" which is not a valid scope',
    ]);
  });

  it('rejects a valid scope key that is not among the requested scopes', () => {
    const errors = validateConnectScopeJustifications(requested, {
      ModelsDelete: 'We need to delete models.',
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('ModelsDelete');
    expect(errors[0]).toContain('not among the requested scopes');
  });

  it('rejects an empty value', () => {
    const errors = validateConnectScopeJustifications(requested, { ModelsRead: '' });
    expect(errors).toEqual(['scopeJustifications["ModelsRead"] must be a non-empty string']);
  });

  it('rejects a value longer than SCOPE_JUSTIFICATION_MAX_LENGTH', () => {
    const tooLong = 'a'.repeat(SCOPE_JUSTIFICATION_MAX_LENGTH + 1);
    const errors = validateConnectScopeJustifications(requested, { ModelsRead: tooLong });
    expect(errors).toEqual([
      `scopeJustifications["ModelsRead"] must be ≤${SCOPE_JUSTIFICATION_MAX_LENGTH} chars`,
    ]);
  });

  it('accepts a value exactly at the length bound', () => {
    const atBound = 'a'.repeat(SCOPE_JUSTIFICATION_MAX_LENGTH);
    expect(validateConnectScopeJustifications(requested, { ModelsRead: atBound })).toEqual([]);
  });

  it('SCOPE_JUSTIFICATION_MAX_LENGTH is 500 (shared bound)', () => {
    expect(SCOPE_JUSTIFICATION_MAX_LENGTH).toBe(500);
  });
});

describe('SENSITIVE_TOKEN_SCOPES (OAuth sensitive taxonomy)', () => {
  // The auditable expected set — money (BuzzRead/SocialTip + buzz-spending writes),
  // private-data reads (UserRead PII, NotificationsRead, VaultRead, AppDataRead), and
  // every cross-user/account write+delete. Reads of PUBLIC data (the AppsRead catalog
  // included) and the opt-in App-Block scopes are NOT sensitive.
  const EXPECTED_SENSITIVE =
    TokenScope.UserRead |
    TokenScope.UserWrite |
    TokenScope.ModelsWrite |
    TokenScope.ModelsDelete |
    TokenScope.MediaWrite |
    TokenScope.MediaDelete |
    TokenScope.ArticlesWrite |
    TokenScope.ArticlesDelete |
    TokenScope.BountiesWrite |
    TokenScope.BountiesDelete |
    TokenScope.AIServicesWrite |
    TokenScope.BuzzRead |
    TokenScope.CollectionsWrite |
    TokenScope.SocialWrite |
    TokenScope.SocialTip |
    TokenScope.NotificationsRead |
    TokenScope.NotificationsWrite |
    TokenScope.VaultRead |
    TokenScope.VaultWrite |
    TokenScope.AppDataRead |
    TokenScope.CreatorReactionsRead;

  it('is EXACTLY the expected sensitive bitmask', () => {
    expect(SENSITIVE_TOKEN_SCOPES).toBe(EXPECTED_SENSITIVE);
    // Spelled out as the set of enum-keys for a human to eyeball.
    expect(tokenScopeMaskToList(SENSITIVE_TOKEN_SCOPES).map((s) => s.key)).toEqual([
      'UserRead',
      'UserWrite',
      'ModelsWrite',
      'ModelsDelete',
      'MediaWrite',
      'MediaDelete',
      'ArticlesWrite',
      'ArticlesDelete',
      'BountiesWrite',
      'BountiesDelete',
      'AIServicesWrite',
      'BuzzRead',
      'CollectionsWrite',
      'SocialWrite',
      'SocialTip',
      'NotificationsRead',
      'NotificationsWrite',
      'VaultRead',
      'VaultWrite',
      'AppDataRead',
      'CreatorReactionsRead',
    ]);
  });

  it('every set bit is a DEFINED single-bit TokenScope (⊆ ALL_SCOPES, none dangling)', () => {
    // No bit outside the union of every defined scope bit.
    expect(SENSITIVE_TOKEN_SCOPES & ~ALL_SCOPES).toBe(0n);
    // And each individual bit resolves to a real single-bit enum key.
    for (const { bit, key } of tokenScopeMaskToList(SENSITIVE_TOKEN_SCOPES)) {
      expect(tokenScopeKeyByBit(bit)).toBe(key);
    }
  });

  it('EXCLUDES the public-read + opt-in scopes', () => {
    // NotificationsRead/VaultRead are NO LONGER here — they are private-data reads
    // and were promoted into SENSITIVE_TOKEN_SCOPES.
    for (const bit of [
      TokenScope.ModelsRead,
      TokenScope.MediaRead,
      TokenScope.ArticlesRead,
      TokenScope.BountiesRead,
      TokenScope.AIServicesRead,
      TokenScope.CollectionsRead,
      TokenScope.AppBlocksSubmit,
      TokenScope.AppBlocksDevTunnel,
      TokenScope.LinkConnect,
      TokenScope.AppsRead,
    ]) {
      expect(SENSITIVE_TOKEN_SCOPES & bit).toBe(0n);
    }
  });

  it('isSensitiveTokenScope — single-bit spot checks', () => {
    expect(isSensitiveTokenScope(TokenScope.ModelsWrite)).toBe(true);
    expect(isSensitiveTokenScope(TokenScope.UserRead)).toBe(true);
    expect(isSensitiveTokenScope(TokenScope.BuzzRead)).toBe(true);
    expect(isSensitiveTokenScope(TokenScope.SocialTip)).toBe(true);
    // Private-data reads are sensitive.
    expect(isSensitiveTokenScope(TokenScope.NotificationsRead)).toBe(true);
    expect(isSensitiveTokenScope(TokenScope.VaultRead)).toBe(true);
    // Public-data reads stay non-sensitive.
    expect(isSensitiveTokenScope(TokenScope.ModelsRead)).toBe(false);
    expect(isSensitiveTokenScope(TokenScope.MediaRead)).toBe(false);
    expect(isSensitiveTokenScope(TokenScope.AppBlocksSubmit)).toBe(false);
    expect(isSensitiveTokenScope(TokenScope.LinkConnect)).toBe(false);
    expect(isSensitiveTokenScope(0n)).toBe(false);
  });

  it('AppDataRead (a private-data read) is sensitive; AppsRead (the public catalog) is not', () => {
    // Literal bits, not the enum: AppDataRead = 2^32, AppsRead = 2^31.
    expect(isSensitiveTokenScope(4294967296n)).toBe(true);
    expect(isSensitiveTokenScope(2147483648n)).toBe(false);
    expect(SENSITIVE_TOKEN_SCOPES & 4294967296n).toBe(4294967296n);
    expect(SENSITIVE_TOKEN_SCOPES & 2147483648n).toBe(0n);
  });

  it('isSensitiveTokenScope — a mask is sensitive iff it intersects the set', () => {
    // A read-only mask is not sensitive…
    expect(isSensitiveTokenScope(TokenScope.ModelsRead | TokenScope.MediaRead)).toBe(false);
    // …but add one sensitive bit and it is.
    expect(isSensitiveTokenScope(TokenScope.ModelsRead | TokenScope.ModelsWrite)).toBe(true);
  });
});

describe('validateConnectScopeJustifications — the offline_access declaration', () => {
  it('accepts offline_access with a reason whatever the mask (it is a grant, not a scope bit)', () => {
    expect(validateConnectScopeJustifications(0n, { offline_access: 'syncs nightly' })).toEqual([]);
    expect(
      validateConnectScopeJustifications(TokenScope.ModelsRead, { offline_access: 'syncs nightly' })
    ).toEqual([]);
  });

  it('refuses a blank declaration, like any blank justification', () => {
    expect(validateConnectScopeJustifications(0n, { offline_access: '  ' })).toEqual([
      'scopeJustifications["offline_access"] must be a non-empty string',
    ]);
  });

  it('bounds its length like any justification', () => {
    expect(validateConnectScopeJustifications(0n, { offline_access: 'x'.repeat(501) })).toEqual([
      'scopeJustifications["offline_access"] must be ≤500 chars',
    ]);
  });

  it('a near-miss key is still an unknown scope (only the exact reserved key is special)', () => {
    expect(validateConnectScopeJustifications(0n, { 'offline_access ': 'x' })).toEqual([
      'scopeJustifications references "offline_access " which is not a valid scope',
    ]);
  });
});
