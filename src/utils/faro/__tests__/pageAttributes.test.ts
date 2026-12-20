import { describe, expect, it } from 'vitest';
import { deepRedact } from '~/utils/faro/redact';
import {
  buildRumPageAttributes,
  hardLoadDeferredSsr,
  isHardLoadSignedIn,
} from '~/utils/faro/pageAttributes';

// Wire strings: RUM queries match `page_attr_render_mode` / `page_attr_viewer` /
// `page_attr_deferred_ssr` on these values.
describe('buildRumPageAttributes', () => {
  // The input `_app` derives from a shell's pageProps: no session, `hasAuthCookie: true` (a shell
  // is only served with a session cookie).
  it('a shell hard load is `shell` + `signed-in`', () => {
    expect(buildRumPageAttributes({ shell: true, signedIn: true, deferredSsr: 'none' })).toEqual({
      render_mode: 'shell',
      viewer: 'signed-in',
      deferred_ssr: 'none',
    });
  });

  it('a full render with a session is `ssr` + `signed-in`', () => {
    expect(buildRumPageAttributes({ shell: false, signedIn: true, deferredSsr: 'none' })).toEqual({
      render_mode: 'ssr',
      viewer: 'signed-in',
      deferred_ssr: 'none',
    });
  });

  it('a full render without a session is `ssr` + `anon`', () => {
    expect(buildRumPageAttributes({ shell: false, signedIn: false, deferredSsr: 'none' })).toEqual({
      render_mode: 'ssr',
      viewer: 'anon',
      deferred_ssr: 'none',
    });
  });

  it('a signed-in full render in the hero shell is `ssr` + `signed-in` + `hero`', () => {
    expect(buildRumPageAttributes({ shell: false, signedIn: true, deferredSsr: 'hero' })).toEqual({
      render_mode: 'ssr',
      viewer: 'signed-in',
      deferred_ssr: 'hero',
    });
  });

  it('a signed-in full render in the loader shell carries `loader`', () => {
    expect(
      buildRumPageAttributes({ shell: false, signedIn: true, deferredSsr: 'loader' }).deferred_ssr
    ).toBe('loader');
  });

  it('passes the beforeSend PII scrub unchanged, nested where Faro puts it', () => {
    for (const shell of [true, false]) {
      for (const signedIn of [true, false]) {
        for (const deferredSsr of ['hero', 'loader', 'none'] as const) {
          const attributes = buildRumPageAttributes({ shell, signedIn, deferredSsr });
          const meta = { page: { url: 'https://civitai.test/images/1', attributes } };
          expect(deepRedact(meta).page.attributes).toEqual(attributes);
        }
      }
    }
  });
});

// Inputs are the pageProps shapes `_app.getInitialProps` returns for each kind of hard load.
describe('isHardLoadSignedIn', () => {
  it('a shell (no session, `hasAuthCookie: true`) is signed in', () => {
    expect(isHardLoadSignedIn({ hasAuthCookie: true })).toBe(true);
  });

  it('a full render with a resolved session is signed in', () => {
    expect(isHardLoadSignedIn({ session: { user: { id: 1 } }, hasAuthCookie: true })).toBe(true);
  });

  it('a resolved session counts on its own, whatever `hasAuthCookie` says', () => {
    expect(isHardLoadSignedIn({ session: { user: { id: 1 } }, hasAuthCookie: false })).toBe(true);
  });

  it('a full render without a session (no cookie, or a rejected one) is anon', () => {
    expect(isHardLoadSignedIn({ session: null, hasAuthCookie: false })).toBe(false);
  });
});

// Inputs are the pageProps shapes the trial pages' getServerSideProps return (model-detail's
// `pageResult`, and the image / post / user pages), and a static shell's, which has neither key.
describe('hardLoadDeferredSsr', () => {
  it('the model page in the skip arm with the hero shell is `hero`', () => {
    expect(hardLoadDeferredSsr({ deferredSsr: true, shellHero: true })).toBe('hero');
  });

  it('the skip arm without the hero (the loader shell) is `loader`', () => {
    expect(hardLoadDeferredSsr({ deferredSsr: true })).toBe('loader');
  });

  it('a full render (`deferredSsr: false`) is `none`, whatever `shellHero` says', () => {
    expect(hardLoadDeferredSsr({ deferredSsr: false })).toBe('none');
    expect(hardLoadDeferredSsr({ deferredSsr: false, shellHero: true })).toBe('none');
  });

  it('a page outside the trials, or a static shell (no keys), is `none`', () => {
    expect(hardLoadDeferredSsr({})).toBe('none');
  });

  it('only the literal `true` counts (pageProps are JSON, never coerced)', () => {
    expect(hardLoadDeferredSsr({ deferredSsr: 'true', shellHero: true })).toBe('none');
    expect(hardLoadDeferredSsr({ deferredSsr: true, shellHero: 'true' })).toBe('loader');
  });
});
