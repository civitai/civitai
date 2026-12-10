import { describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';

/**
 * `shellRefusal`: which requests get the static shell. Every case starts from one request that
 * gets it and changes ONE fact, so each refusal is reached on its own — no earlier check can be the
 * one that answers. The kill switch is the real `shellMaster` registry entry over a Flipt stub that
 * answers per key, so a wrong key or a per-user evaluation turns it red.
 */

const flipt = vi.hoisted(() => ({
  on: new Set<string>(),
  entities: [] as string[],
}));

vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  ensureFliptInitialized: vi.fn(async () => undefined),
  isFliptSync: vi.fn((key: string, entity: string) => {
    if (key === 'shell-master') flipt.entities.push(entity);
    return flipt.on.has(key) ? true : null;
  }),
}));

import { resolveShellMode, shellRefusal } from '~/server/shell/shell-mode';

const ROUTE = '/images/[imageId]';

type Req = {
  method: string;
  url: string;
  headers: Record<string, string>;
};

// Each flag evaluation is memoised per (user, host) for 10 s, so every case that reaches the kill
// switch gets its own host.
let hostSeq = 0;
function eligible(over: Partial<Req> = {}, headers: Record<string, string> = {}): Req {
  return {
    method: 'GET',
    url: '/images/123?postId=5',
    ...over,
    headers: {
      host: `shell-mode-${++hostSeq}.test`,
      cookie: '__Secure-civ-token=a.b.c; civ-shell-images=1',
      'cf-ipcountry': 'US',
      ...headers,
    },
  };
}

const refusal = (req: Req, pathname = ROUTE) => shellRefusal(req as never, pathname);

describe('shellRefusal', () => {
  it('serves the shell to a signed-in browser request with the route cookie and the switch on', async () => {
    flipt.on = new Set(['shell-master']);
    expect(await refusal(eligible())).toBeNull();
    expect(await resolveShellMode(eligible() as never, ROUTE)).toBe('images');
  });

  it('does not count a shared-slot cookie on a site listed host as a session', async () => {
    flipt.on = new Set(['shell-master']);
    // Cookie names carry their __Secure-/__Host- prefixes only on an https deploy.
    vi.stubEnv('NEXT_PUBLIC_BASE_URL', 'https://civitai.red');
    vi.stubEnv('AUTH_SESSION_COOKIE_MODE_BY_SITE', 'civitai.red:host');
    try {
      const shared = '__Secure-civ-token=a.b.c; civ-shell-images=1';
      expect(await refusal(eligible({}, { host: 'civitai.red', cookie: shared }))).toBe(
        'no-session-cookie'
      );
      const own = '__Host-civ-token=a.b.c; civ-shell-images=1';
      expect(await refusal(eligible({}, { host: 'civitai.red', cookie: own }))).not.toBe(
        'no-session-cookie'
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('accepts the legacy session cookie family too', async () => {
    flipt.on = new Set(['shell-master']);
    const req = eligible({}, { cookie: '__Secure-civitai-token=legacy; civ-shell-images=1' });
    expect(await refusal(req)).toBeNull();
  });

  it('reads the kill switch with no user: one switch for everyone', async () => {
    flipt.on = new Set(['shell-master']);
    flipt.entities = [];
    await refusal(eligible());
    expect(flipt.entities).toEqual(['anonymous']);
  });

  it.each<[string, Req, string?]>([
    ['method', eligible({ method: 'HEAD' })],
    ['route', eligible(), '/posts/[postId]/[[...postSlug]]'],
    ['data-request', eligible({ url: '/_next/data/build/images/123.json' })],
    ['data-request', eligible({}, { 'x-nextjs-data': '1' })],
    ['bypass', eligible({ url: '/images/123?postId=5&civ-shell=0' })],
    ['verified-bot', eligible({}, { 'x-civitai-verified-bot': 'googlebot' })],
    ['authorization', eligible({}, { authorization: 'Bearer key' })],
    ['query-token', eligible({ url: '/images/123?token=abc' })],
    ['no-session-cookie', eligible({}, { cookie: 'civ-shell-images=1' })],
    ['no-session-cookie', eligible({}, { cookie: '' })],
    ['no-route-cookie', eligible({}, { cookie: '__Secure-civ-token=a.b.c' })],
    ['no-route-cookie', eligible({}, { cookie: '__Secure-civ-token=a.b.c; civ-shell-images=0' })],
    ['region', eligible({}, { 'cf-ipcountry': 'GB' })],
    ['region', eligible({}, { 'x-isuk': '1' })],
    // A path the moderator guard owns, reached through the route (a rewrite).
    ['auth-guard', eligible({ url: '/moderator/images/123' })],
  ])('refuses with %s', async (reason, req, pathname) => {
    flipt.on = new Set(['shell-master']);
    expect(await refusal(req, pathname)).toBe(reason);
    expect(await resolveShellMode(req as never, pathname ?? ROUTE)).toBeNull();
  });

  it('refuses with kill-switch while shell-master is off or Flipt has no answer', async () => {
    flipt.on = new Set(['shell-images']);
    expect(await refusal(eligible())).toBe('kill-switch');
  });

  it('a civ-shell value other than 0 is not the bypass', async () => {
    flipt.on = new Set(['shell-master']);
    expect(await refusal(eligible({ url: '/images/123?civ-shell=1' }))).toBeNull();
  });
});

/**
 * The canonical path (`~/server/shell/shell-canonical`): the edge rewrites every eligible
 * `/images/<id>` to `/images/shell?cs=<scheme>` and passes the original URL in a header. The same
 * refusals hold, judged on the ORIGINAL URL as well as the canonical one, and a missing or invalid
 * original refuses. (No scheme cookie renders dark, so `cs=dark` is this viewer's key.)
 */
describe('shellRefusal on the canonical path', () => {
  const canonical = (orig: string | undefined, headers: Record<string, string> = {}) =>
    eligible(
      { url: '/images/shell?cs=dark' },
      { ...(orig === undefined ? {} : { 'x-civ-shell-orig': orig }), ...headers }
    );

  it('serves the shell for a valid original URL', async () => {
    flipt.on = new Set(['shell-master']);
    expect(await refusal(canonical('/images/123?postId=5'))).toBeNull();
    expect(await resolveShellMode(canonical('/images/123') as never, ROUTE)).toBe('images');
  });

  it.each<[string, Req]>([
    ['original-url', canonical(undefined)],
    ['original-url', canonical('')],
    ['original-url', canonical('https://evil.example/images/1')],
    ['original-url', canonical('//evil.example/images/1')],
    ['original-url', canonical('/models/1')],
    ['original-url', canonical('/images/shell')],
    ['method', { ...canonical('/images/123'), method: 'HEAD' }],
    ['data-request', canonical('/images/123', { 'x-nextjs-data': '1' })],
    // Judged on the original URL: the canonical URL itself carries no query.
    ['bypass', canonical('/images/123?postId=5&civ-shell=0')],
    ['query-token', canonical('/images/123?token=abc')],
    ['verified-bot', canonical('/images/123', { 'x-civitai-verified-bot': 'googlebot' })],
    ['authorization', canonical('/images/123', { authorization: 'Bearer key' })],
    ['no-session-cookie', canonical('/images/123', { cookie: 'civ-shell-images=1' })],
    ['no-route-cookie', canonical('/images/123', { cookie: '__Secure-civ-token=a.b.c' })],
    ['region', canonical('/images/123', { 'cf-ipcountry': 'GB' })],
  ])('refuses with %s', async (reason, req) => {
    flipt.on = new Set(['shell-master']);
    expect(await refusal(req)).toBe(reason);
    expect(await resolveShellMode(req as never, ROUTE)).toBeNull();
  });

  it('refuses with kill-switch while shell-master is off', async () => {
    flipt.on = new Set(['shell-images']);
    expect(await refusal(canonical('/images/123'))).toBe('kill-switch');
  });

  it('a real image URL ignores the header entirely', async () => {
    flipt.on = new Set(['shell-master']);
    const req = eligible({}, { 'x-civ-shell-orig': '/images/1?civ-shell=0&token=abc' });
    expect(await refusal(req)).toBeNull();
  });
});

/**
 * The model page's shell: on top of `shell-master`, its own kill switch (`shell-models-master`,
 * read with no user), and only the canonical page shape — an id plus one slug segment. A bare id
 * always redirects (when the name has a slug), so it gets the full render directly.
 */
describe('shellRefusal on the model page', () => {
  const MODELS = '/models/[id]/[[...slug]]';
  const model = (url: string, headers: Record<string, string> = {}) =>
    eligible({ url }, { cookie: '__Secure-civ-token=a.b.c; civ-shell-models=1', ...headers });

  it('serves the shell with both switches on, for an id and one slug segment', async () => {
    flipt.on = new Set(['shell-master', 'shell-models-master']);
    expect(await refusal(model('/models/123/lantern-glow'), MODELS)).toBeNull();
    expect(await refusal(model('/models/123/lantern-glow?modelVersionId=9'), MODELS)).toBeNull();
    expect(await resolveShellMode(model('/models/9/a-1') as never, MODELS)).toBe('models');
    // The bounds themselves: a 16-digit id and a 300-character slug are eligible.
    expect(await refusal(model(`/models/${'9'.repeat(16)}/a`), MODELS)).toBeNull();
    expect(await refusal(model(`/models/1/${'a'.repeat(300)}`), MODELS)).toBeNull();
  });

  it.each([
    ['a bare id', '/models/123'],
    ['a bare id with a query', '/models/123?modelVersionId=9'],
    ['a trailing slash', '/models/123/'],
    ['two slug segments', '/models/123/lantern-glow/extra'],
    ['an uppercase slug', '/models/123/Lantern-Glow'],
    ['an encoded slug', '/models/123/lantern%20glow'],
    ['a non-numeric id', '/models/abc/lantern-glow'],
    ['a 17-digit id', `/models/${'9'.repeat(17)}/lantern-glow`],
    ['a 301-character slug', `/models/1/${'a'.repeat(301)}`],
  ])('refuses %s with page-path, before any cookie or flag is read', async (_, url) => {
    flipt.on = new Set(['shell-master', 'shell-models-master']);
    flipt.entities = [];
    expect(await refusal(model(url), MODELS)).toBe('page-path');
    // Decided from the URL alone: the kill switch was never evaluated.
    expect(flipt.entities).toEqual([]);
    // ...and before the cookies: with none at all it is still page-path.
    expect(await refusal(model(url, { cookie: '' }), MODELS)).toBe('page-path');
  });

  it('refuses with route-kill-switch while shell-models-master is off', async () => {
    flipt.on = new Set(['shell-master', 'shell-models']);
    expect(await refusal(model('/models/123/lantern-glow'), MODELS)).toBe('route-kill-switch');
  });

  it('shell-master off still refuses first, with kill-switch', async () => {
    flipt.on = new Set(['shell-models-master']);
    expect(await refusal(model('/models/123/lantern-glow'), MODELS)).toBe('kill-switch');
  });

  it('the model switch does not touch the image shell', async () => {
    flipt.on = new Set(['shell-master']);
    expect(await refusal(eligible())).toBeNull();
    expect(await refusal(model('/models/123/lantern-glow'), MODELS)).toBe('route-kill-switch');
  });
});

/**
 * The model page's canonical path, `/models/shell?cs=<scheme>`: the edge rewrites an eligible
 * `/models/<id>/<slug>` there with the original URL in a header. The page shape is judged on the
 * ORIGINAL URL, and `cs` must be the colour scheme this request renders (its cookie, else dark),
 * because the edge cache keys on the URL and the bytes differ by scheme.
 */
describe('shellRefusal on the models canonical path', () => {
  const MODELS = '/models/[id]/[[...slug]]';
  const SESSION = '__Secure-civ-token=a.b.c; civ-shell-models=1';
  const canonical = (orig: string | undefined, cs: string | null, cookie = SESSION) =>
    eligible(
      { url: cs === null ? '/models/shell' : `/models/shell?cs=${cs}` },
      { cookie, ...(orig === undefined ? {} : { 'x-civ-shell-orig': orig }) }
    );
  const on = () => (flipt.on = new Set(['shell-master', 'shell-models-master']));

  it('serves the shell for an id-plus-slug original and the matching scheme', async () => {
    on();
    // Judged on the original: `/models/shell` itself is not an id-plus-slug path.
    expect(
      await refusal(canonical('/models/123/lantern-glow?modelVersionId=9', 'dark'), MODELS)
    ).toBeNull();
    expect(
      await refusal(
        canonical('/models/1/a', 'light', `${SESSION}; mantine-color-scheme=light`),
        MODELS
      )
    ).toBeNull();
    expect(
      await refusal(
        canonical('/models/1/a', 'auto', `${SESSION}; mantine-color-scheme=auto`),
        MODELS
      )
    ).toBeNull();
    // An absent or invalid cookie renders dark, so dark is the key it must carry — including a
    // value that only a SECOND percent-decode would turn into a scheme.
    expect(
      await refusal(
        canonical('/models/1/a', 'dark', `${SESSION}; mantine-color-scheme=%256Cight`),
        MODELS
      )
    ).toBeNull();
    expect(
      await refusal(
        canonical('/models/1/a', 'dark', `${SESSION}; mantine-color-scheme=purple`),
        MODELS
      )
    ).toBeNull();
  });

  it.each<[string, Req]>([
    ['no cs at all', canonical('/models/1/a', null)],
    ['cs for another scheme', canonical('/models/1/a', 'light')],
    [
      'cs naming the invalid cookie value',
      canonical('/models/1/a', 'purple', `${SESSION}; mantine-color-scheme=purple`),
    ],
    [
      'dark cs for a light viewer',
      canonical('/models/1/a', 'dark', `${SESSION}; mantine-color-scheme=light`),
    ],
  ])('refuses %s with color-scheme', async (_, req) => {
    on();
    expect(await refusal(req, MODELS)).toBe('color-scheme');
  });

  it.each<[string, Req]>([
    ['a bare-id original', canonical('/models/123', 'dark')],
    ['no original', canonical(undefined, 'dark')],
    ['an image original', canonical('/images/1', 'dark')],
  ])('refuses %s with original-url', async (_, req) => {
    on();
    expect(await refusal(req, MODELS)).toBe('original-url');
  });

  it('the image canonical path checks cs too: one without it is refused', async () => {
    flipt.on = new Set(['shell-master']);
    const req = eligible({ url: '/images/shell' }, { 'x-civ-shell-orig': '/images/1' });
    expect(await refusal(req)).toBe('color-scheme');
  });
});

/**
 * The image page's canonical path, `/images/shell?cs=<scheme>`: as for models, `cs` must be the
 * colour scheme this request renders (its cookie, else dark), because the edge cache keys on the
 * URL and the shell's bytes differ by scheme.
 */
describe('shellRefusal on the images canonical path: the colour scheme', () => {
  const SESSION = '__Secure-civ-token=a.b.c; civ-shell-images=1';
  const canonical = (cs: string | null, cookie = SESSION, orig = '/images/123?postId=5') =>
    eligible(
      { url: cs === null ? '/images/shell' : `/images/shell?cs=${cs}` },
      { cookie, 'x-civ-shell-orig': orig }
    );
  const on = () => (flipt.on = new Set(['shell-master']));

  it.each<[string, Req]>([
    ['no scheme cookie, dark', canonical('dark')],
    ['a light cookie, light', canonical('light', `${SESSION}; mantine-color-scheme=light`)],
    ['an auto cookie, auto', canonical('auto', `${SESSION}; mantine-color-scheme=auto`)],
    ['a dark cookie, dark', canonical('dark', `${SESSION}; mantine-color-scheme=dark`)],
    // An invalid cookie renders dark, so dark is the key it must carry — including a value that
    // only a SECOND percent-decode would turn into a scheme (the jar decodes once).
    ['an invalid cookie, dark', canonical('dark', `${SESSION}; mantine-color-scheme=purple`)],
    [
      'a cookie that is a scheme only after a second decode, dark',
      canonical('dark', `${SESSION}; mantine-color-scheme=%256Cight`),
    ],
  ])('serves the shell for %s', async (_, req) => {
    on();
    expect(await refusal(req)).toBeNull();
    expect(await resolveShellMode(req as never, ROUTE)).toBe('images');
  });

  it.each<[string, Req]>([
    ['no cs at all', canonical(null)],
    ['an empty cs', canonical('')],
    ['cs for another scheme', canonical('light')],
    [
      'cs naming the invalid cookie value',
      canonical('purple', `${SESSION}; mantine-color-scheme=purple`),
    ],
    ['dark cs for a light viewer', canonical('dark', `${SESSION}; mantine-color-scheme=light`)],
    ['dark cs for an auto viewer', canonical('dark', `${SESSION}; mantine-color-scheme=auto`)],
    ['light cs for an auto viewer', canonical('light', `${SESSION}; mantine-color-scheme=auto`)],
    [
      'light cs for a cookie that is light only after a second decode',
      canonical('light', `${SESSION}; mantine-color-scheme=%256Cight`),
    ],
    // Only the canonical URL's own `cs` counts, never one in the original URL.
    ['cs only in the original URL', canonical(null, SESSION, '/images/123?cs=dark')],
  ])('refuses %s with color-scheme', async (_, req) => {
    on();
    expect(await refusal(req)).toBe('color-scheme');
    expect(await resolveShellMode(req as never, ROUTE)).toBeNull();
  });

  it('a real image URL is not checked: it carries no scheme and is never stored', async () => {
    on();
    const req = eligible(
      { url: '/images/123?cs=light' },
      { cookie: '__Secure-civ-token=a.b.c; civ-shell-images=1' }
    );
    expect(await refusal(req)).toBeNull();
  });
});
