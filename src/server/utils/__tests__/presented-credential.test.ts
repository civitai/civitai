import { describe, expect, it } from 'vitest';

import {
  PRESENTED_CREDENTIALS,
  PRESENTED_SESSION_COOKIE_NAMES,
  presentedCredential,
} from '~/server/utils/presented-credential';

describe('PRESENTED_SESSION_COOKIE_NAMES', () => {
  it('is exactly the session cookie names the edge routes match', () => {
    // The literal list in the feed-go edge route matchers' Cookie regex, as a whole set, so a name
    // added or dropped on either side shows up as a red test, not as a silently different split.
    expect([...PRESENTED_SESSION_COOKIE_NAMES].sort()).toEqual(
      [
        '__Host-civ-token',
        '__Secure-civ-token',
        'civ-token',
        '__Secure-civitai-token',
        'civitai-token',
      ].sort()
    );
  });
});

describe('presentedCredential', () => {
  it.each([
    // [headers, url, expected]
    [{}, '/api/v1/models', 'none'],
    [undefined, undefined, 'none'],
    [{ authorization: 'Bearer abc' }, '/api/v1/models', 'authorization'],
    [{ authorization: '' }, '/api/v1/models', 'authorization'], // present, even empty
    [{}, '/api/v1/models?token=abc', 'query_token'],
    [{}, '/api/v1/models?limit=1&token=abc', 'query_token'],
    [{}, '/api/v1/models?token=', 'none'], // empty token is no credential
    [{}, '/api/v1/models?tokens=abc', 'none'],
    [{}, '/api/v1/token?x=1', 'none'], // `token` in the path, not the query
    [{ cookie: '__Secure-civ-token=v' }, '/api/trpc/model.getAll', 'session_cookie'],
    [{ cookie: 'a=1; __Host-civ-token=v; b=2' }, '/api/trpc/x', 'session_cookie'],
    [{ cookie: 'civitai-token=v' }, '/api/trpc/x', 'session_cookie'],
    [{ cookie: '__Secure-civ-token' }, '/api/trpc/x', 'session_cookie'], // name alone
    [{ cookie: 'civ-token-other=v; xciv-token=v' }, '/api/trpc/x', 'none'],
    [{ cookie: 'civitai-so-bucket=12' }, '/api/trpc/x', 'none'],
    [{ cookie: ['a=1', 'civ-token=v'] }, '/api/trpc/x', 'session_cookie'],
    // Precedence follows the edge routes: header, then query token, then cookie.
    [{ authorization: 'Bearer a', cookie: 'civ-token=v' }, '/x?token=t', 'authorization'],
    [{ cookie: 'civ-token=v' }, '/x?token=t', 'query_token'],
  ])('%j %s -> %s', (headers, url, expected) => {
    expect(presentedCredential(headers as never, url as never)).toBe(expected);
  });

  it('only ever returns one of the four labels, and never throws', () => {
    const allowed = new Set<string>(PRESENTED_CREDENTIALS);
    const hostile = Object.defineProperty({}, 'authorization', {
      get() {
        throw new Error('boom');
      },
    });
    for (const [headers, url] of [
      [hostile, '/x'],
      [{ cookie: 42 }, '/x'],
      [{}, '/x?token=%E0%A4%A'],
      [{}, 42],
    ] as const) {
      const out = presentedCredential(headers as never, url as never);
      expect(allowed.has(out)).toBe(true);
    }
    expect(presentedCredential(hostile as never, '/x')).toBe('none');
  });
});
