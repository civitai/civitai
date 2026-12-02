import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { resolveStorePageGate } from '~/components/Apps/resolveStorePageGate';
import { safeAppsReturnTo } from '~/shared/utils/apps-return-to';

/**
 * What a viewer WITHOUT store access gets from the `/apps` store pages: Request access, with a
 * `returnTo` that brings an instant approval back to the page they asked for, instead of a 404.
 * Every expected value is a literal.
 */

const NO_ACCESS = {};
const STORE = { appListings: true };
const MEMBER = { id: 7, bannedAt: null };
const BANNED = { id: 9, bannedAt: new Date('2026-09-01T00:00:00Z') };

const requestAccess = (returnTo: string) => ({
  redirect: {
    destination: `/apps/build?request-access=1&returnTo=${encodeURIComponent(returnTo)}`,
    permanent: false,
  },
});
const login = (returnUrl: string) => ({
  redirect: {
    destination: `/login?returnUrl=${encodeURIComponent(returnUrl)}&reason=perform-action`,
    permanent: false,
  },
});

describe('resolveStorePageGate', () => {
  it('🔴 a signed-in viewer without store access is sent (302) to Request access, returnTo = the page', () => {
    expect(
      resolveStorePageGate({ features: NO_ACCESS, user: MEMBER, resolvedUrl: '/apps/store' })
    ).toEqual({
      redirect: {
        destination: '/apps/build?request-access=1&returnTo=%2Fapps%2Fstore',
        permanent: false,
      },
    });
    expect(
      resolveStorePageGate({
        features: undefined,
        user: MEMBER,
        resolvedUrl: '/apps/run/sketch-pad?from=share',
      })
    ).toEqual(requestAccess('/apps/run/sketch-pad?from=share'));
  });

  it('a viewer with store access is not redirected', () => {
    for (const features of [STORE, { appBlocks: true }, { appListingsPublicExternal: true }]) {
      expect(resolveStorePageGate({ features, user: MEMBER, resolvedUrl: '/apps/store' })).toEqual({
        props: {},
      });
    }
    // Signed out WITH access (a widened anon flag): renders, never a login wall.
    expect(
      resolveStorePageGate({ features: STORE, user: null, resolvedUrl: '/apps/store' })
    ).toEqual({ props: {} });
  });

  it('🔴 signed out without store access: sign-in, returning to the SAME page (which then redirects)', () => {
    expect(
      resolveStorePageGate({
        features: NO_ACCESS,
        user: null,
        resolvedUrl: '/apps/store-preview/x',
      })
    ).toEqual({
      redirect: {
        destination: '/login?returnUrl=%2Fapps%2Fstore-preview%2Fx&reason=perform-action',
        permanent: false,
      },
    });
    expect(
      resolveStorePageGate({ features: NO_ACCESS, user: undefined, resolvedUrl: '/apps' })
    ).toEqual(login('/apps'));
  });

  it('banned: notFound, as before', () => {
    expect(
      resolveStorePageGate({ features: NO_ACCESS, user: BANNED, resolvedUrl: '/apps/store' })
    ).toEqual({ notFound: true });
  });

  it('🔴 the redirect does not depend on what the slug is: only returnTo echoes the request', () => {
    // The gate never sees a listing, so an existing, a restricted and a made-up slug cannot
    // differ. Pinned as the shape of the answer: strip the echoed path and they are one value.
    const answers = ['/apps/run/real-app', '/apps/run/mods-only-app', '/apps/run/no-such-app'].map(
      (url) =>
        JSON.stringify(
          resolveStorePageGate({ features: NO_ACCESS, user: MEMBER, resolvedUrl: url })
        )
          .split(encodeURIComponent(url))
          .join('<url>')
    );
    expect(new Set(answers).size).toBe(1);
    expect(answers[0]).toBe(
      '{"redirect":{"destination":"/apps/build?request-access=1&returnTo=<url>","permanent":false}}'
    );
  });

  it('an unusable resolvedUrl drops returnTo rather than carrying it', () => {
    expect(
      resolveStorePageGate({
        features: NO_ACCESS,
        user: MEMBER,
        resolvedUrl: '//evil.example/apps',
      })
    ).toEqual({ redirect: { destination: '/apps/build?request-access=1', permanent: false } });
    expect(
      resolveStorePageGate({ features: NO_ACCESS, user: null, resolvedUrl: undefined })
    ).toEqual(login('/apps/build?request-access=1'));
  });
});

describe('safeAppsReturnTo', () => {
  it.each([
    ['/apps', '/apps'],
    ['/apps/store', '/apps/store'],
    ['/apps/store?category=generation&sort=new', '/apps/store?category=generation&sort=new'],
    ['/apps/run/sketch-pad/gallery?from=share#top', '/apps/run/sketch-pad/gallery?from=share#top'],
    ['/apps?ref=a%2Fb', '/apps?ref=a%2Fb'],
    ['/apps/store-preview/my-app', '/apps/store-preview/my-app'],
  ])('accepts %s', (raw, expected) => {
    expect(safeAppsReturnTo(raw)).toBe(expected);
  });

  it.each([
    'https://evil.example/apps',
    'http://civitai.com/apps',
    '//evil.example/apps',
    '///evil.example',
    '/\\evil.example',
    '/apps\\..\\..\\login',
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)//apps',
    'data:text/html,hi',
    '/appsfoo',
    '/login?next=/apps',
    '/',
    '',
    'apps/store',
    ' /apps',
    '/apps/\t/evil.example',
    '/apps/\n',
    '/apps/../login',
    '/apps/%2e%2e/login',
    '/apps/%2E%2E/%2E%2E/login',
    '/apps/%2f%2fevil.example',
    '/apps/%5cevil.example',
    '/apps//evil.example',
    '/apps/%00',
    '%2Fapps',
    '/%61pps',
    `/apps/${'a'.repeat(2050)}`,
  ])('rejects %j', (raw) => {
    expect(safeAppsReturnTo(raw)).toBeNull();
  });

  it('rejects a non-string (a repeated query param arrives as an array)', () => {
    for (const raw of [undefined, null, 42, ['/apps'], { href: '/apps' }]) {
      expect(safeAppsReturnTo(raw)).toBeNull();
    }
  });
});

/**
 * THE LEDGER of `/apps` pages whose store refusal is Request access. It fails when a page is added
 * to or dropped from the set, and when one of them stops passing the viewer or the requested URL.
 * Each listed page's behaviour is also asserted through its `getServerSideProps` where a page test
 * exists (`src/tests/pages/apps/run/run-page-maturity.test.ts`, `go/go-page.test.ts`,
 * `legacy-app-route-maturity.test.ts`) or through its resolver (`resolveAppsHomeAccess.test.ts`).
 *
 * Deliberately NOT here (no store gate, or Request access is no answer for them): `/apps/build`
 * (it IS Request access), `/apps/activity` (runtime-flag gate), `/apps/review*`, `/apps/dev/*`,
 * `/apps/submit`, `/apps/submissions/*`, `/apps/revenue`, `/apps/invites`, and the owner pages
 * under `/apps/<appBlockId>/` and `/apps/listing/<id>/`.
 */
const SRC = path.resolve(__dirname, '../../..');
const GATED_PAGES = [
  'pages/apps/[appBlockId]/index.tsx',
  'pages/apps/go/[listingId].tsx',
  'pages/apps/run/[slug]/[[...path]].tsx',
  'pages/apps/source/[slug].tsx',
  'pages/apps/store-preview.tsx',
  'pages/apps/store-preview/[slug].tsx',
  'pages/apps/store.tsx',
];

function appsPages(): string[] {
  return fs
    .globSync('pages/apps/**/*.tsx', { cwd: SRC })
    .map((f) => f.split(path.sep).join('/'))
    .sort();
}

const strip = (code: string) => code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('the /apps pages that send a refused viewer to Request access', () => {
  it('scans the real pages', () => {
    expect(appsPages().length).toBeGreaterThan(15);
  });

  it('🔴 exactly these pages call resolveStorePageGate, each with the viewer and ctx.resolvedUrl', () => {
    const callers = appsPages().filter((f) =>
      strip(fs.readFileSync(path.join(SRC, f), 'utf8')).includes('resolveStorePageGate(')
    );
    expect(callers).toEqual(GATED_PAGES);
    for (const f of GATED_PAGES) {
      const code = strip(fs.readFileSync(path.join(SRC, f), 'utf8'));
      const call = code.slice(code.indexOf('resolveStorePageGate('));
      const args = call.slice(0, call.indexOf(')') + 1);
      expect(args, f).toMatch(/user: (args\.)?session\?\.user/);
      expect(args, f).toMatch(/resolvedUrl: (args\.)?ctx\.resolvedUrl/);
    }
  });

  it('/apps reaches it through resolveAppsHomeAccess, with ctx.resolvedUrl', () => {
    const code = strip(fs.readFileSync(path.join(SRC, 'pages/apps/index.tsx'), 'utf8'));
    expect(code).toMatch(/resolveAppsHomeAccess\(\{[^}]*resolvedUrl: ctx\.resolvedUrl/);
  });

  it('🔴 no /apps page uses the bare store gate, whose refusal is a 404', () => {
    const bare = appsPages().filter((f) =>
      strip(fs.readFileSync(path.join(SRC, f), 'utf8')).includes('resolveAppsPageAccess(')
    );
    expect(bare).toEqual([]);
  });
});
