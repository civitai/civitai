import { describe, expect, it } from 'vitest';
import {
  APP_BLOCKS_AUTHOR_CREDENTIAL_REFUSED,
  APP_BLOCKS_AUTHOR_PERSONAL_KEY_REFUSED,
  appBlocksAuthorCredentialRefusal,
  isAppBlocksAuthorOauthToken,
  mayAuthorAppBlocks,
} from '~/server/auth/full-user-credential';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * The one rule for which credentials may perform App Blocks author actions (request access,
 * submit / withdraw / publish versions and listings, mint app repo push credentials): a browser
 * session, or the `civitai login` OAuth token. Every personal API key is refused, Full included.
 */

// What `civitai login` holds: the CLI's live `allowedScopes` (UserRead | AppBlocksSubmit |
// AppBlocksDevTunnel | the generation bits).
const CLI_LOGIN_SCOPE = 100777985n;
const cliToken = {
  apiKeyId: 11,
  apiKeyType: 'Access',
  subject: { type: 'oauth', id: 'civitai-cli' },
  tokenScope: CLI_LOGIN_SCOPE,
} as const;
const fullPersonalKey = {
  apiKeyId: 12,
  apiKeyType: 'User',
  subject: { type: 'apiKey', id: 12 },
  tokenScope: TokenScope.Full,
} as const;

describe('appBlocksAuthorCredentialRefusal', () => {
  it('allows a browser session (no bearer credential)', () => {
    expect(appBlocksAuthorCredentialRefusal({})).toBeNull();
    // createContext gives a session the Full scope: that alone is no bearer marker.
    expect(appBlocksAuthorCredentialRefusal({ tokenScope: TokenScope.Full })).toBeNull();
    expect(mayAuthorAppBlocks({ apiKeyId: null, apiKeyType: null, subject: null })).toBe(true);
  });

  it('allows the `civitai login` token', () => {
    expect(CLI_LOGIN_SCOPE & TokenScope.AppBlocksSubmit).toBe(TokenScope.AppBlocksSubmit);
    expect(appBlocksAuthorCredentialRefusal(cliToken)).toBeNull();
    expect(mayAuthorAppBlocks(cliToken)).toBe(true);
  });

  it.each([
    ['Full', TokenScope.Full],
    ['Full plus AppBlocksSubmit', TokenScope.Full | TokenScope.AppBlocksSubmit],
    ['AppBlocksSubmit only', TokenScope.UserRead | TokenScope.AppBlocksSubmit],
    ['the CLI login scope', CLI_LOGIN_SCOPE],
    ['AIServicesWrite', TokenScope.AIServicesWrite],
    ['read-only', TokenScope.UserRead],
  ])(
    'refuses a personal API key holding %s, telling the user to run `civitai login`',
    (_, scope) => {
      const key = { ...fullPersonalKey, tokenScope: scope };
      expect(appBlocksAuthorCredentialRefusal(key)).toBe(APP_BLOCKS_AUTHOR_PERSONAL_KEY_REFUSED);
      expect(mayAuthorAppBlocks(key)).toBe(false);
    }
  );

  it('words a personal-key refusal as its caller asks, and only a personal key’s', () => {
    const asked = 'key management refusal';
    expect(appBlocksAuthorCredentialRefusal(fullPersonalKey, asked)).toBe(asked);
    expect(appBlocksAuthorCredentialRefusal(cliToken, asked)).toBeNull();
    expect(appBlocksAuthorCredentialRefusal({}, asked)).toBeNull();
    expect(
      appBlocksAuthorCredentialRefusal(
        { ...cliToken, subject: { type: 'oauth', id: 'some-app' } },
        asked
      )
    ).toBe(APP_BLOCKS_AUTHOR_CREDENTIAL_REFUSED);
  });

  it('words the personal-key refusal for the user', () => {
    expect(APP_BLOCKS_AUTHOR_PERSONAL_KEY_REFUSED).toBe(
      "Personal API keys can't submit or manage apps or request App Blocks access. Run `civitai login` (or use the website) and try again."
    );
  });

  it.each([
    [
      'another OAuth client carrying AppBlocksSubmit',
      { subject: { type: 'oauth', id: 'some-app' } },
    ],
    ['an App Assistant client', { subject: { type: 'oauth', id: 'app-assistant-51' } }],
    [
      'a client id that only starts with civitai-cli',
      { subject: { type: 'oauth', id: 'civitai-cli-x' } },
    ],
    ['a civitai-cli token without AppBlocksSubmit', { tokenScope: TokenScope.UserRead }],
    ['a civitai-cli token at Full without AppBlocksSubmit', { tokenScope: TokenScope.Full }],
    ['a civitai-cli Refresh token', { apiKeyType: 'Refresh' }],
    ['a civitai-cli-subject User key', { apiKeyType: 'User' }],
    ['a System key with a civitai-cli subject', { apiKeyType: 'System' }],
    ['a civitai-cli token with no key type', { apiKeyType: undefined }],
  ])('refuses %s', (_, override) => {
    const credential = { ...cliToken, ...override } as Parameters<typeof mayAuthorAppBlocks>[0];
    expect(appBlocksAuthorCredentialRefusal(credential)).toBe(APP_BLOCKS_AUTHOR_CREDENTIAL_REFUSED);
    expect(mayAuthorAppBlocks(credential)).toBe(false);
  });

  it('refuses a System key carrying AppBlocksSubmit', () => {
    const systemKey = {
      ...fullPersonalKey,
      apiKeyType: 'System',
      tokenScope: TokenScope.Full | TokenScope.AppBlocksSubmit,
    } as const;
    expect(appBlocksAuthorCredentialRefusal(systemKey)).toBe(APP_BLOCKS_AUTHOR_CREDENTIAL_REFUSED);
  });

  it.each([
    ['only an apiKeyId', { apiKeyId: 5 }],
    ['only a subject', { subject: { type: 'apiKey', id: 5 } }],
    ['only a key type', { apiKeyType: 'User' }],
  ] as const)('treats a credential with %s as a bearer credential, not a session', (_, c) => {
    expect(mayAuthorAppBlocks(c as Parameters<typeof mayAuthorAppBlocks>[0])).toBe(false);
  });
});

describe('isAppBlocksAuthorOauthToken', () => {
  it('is true only for the civitai-cli Access token carrying AppBlocksSubmit', () => {
    expect(isAppBlocksAuthorOauthToken(cliToken)).toBe(true);
    // A session carries no credential, and is no OAuth token.
    expect(isAppBlocksAuthorOauthToken({})).toBe(false);
    expect(isAppBlocksAuthorOauthToken(fullPersonalKey)).toBe(false);
    expect(
      isAppBlocksAuthorOauthToken({ ...cliToken, subject: { type: 'oauth', id: 'some-app' } })
    ).toBe(false);
  });
});
