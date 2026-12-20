import { describe, expect, it } from 'vitest';
import { deepRedact } from '~/utils/faro/redact';
import {
  buildRumPageAttributes,
  hardLoadDeferredSsr,
  isHardLoadSignedIn,
  RUM_MODEL_PAGE_PATHNAME,
} from '~/utils/faro/pageAttributes';
import { SSR_SKIP_PREFETCH_FLAGS } from '~/server/utils/ssr-skip-prefetch';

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

  it('a signed-in model-page render in the hero shell is `ssr` + `signed-in` + `model-hero`', () => {
    expect(
      buildRumPageAttributes({ shell: false, signedIn: true, deferredSsr: 'model-hero' })
    ).toEqual({
      render_mode: 'ssr',
      viewer: 'signed-in',
      deferred_ssr: 'model-hero',
    });
  });

  it('carries `model-loader` and `loader` through unchanged', () => {
    for (const deferredSsr of ['model-loader', 'loader'] as const) {
      expect(
        buildRumPageAttributes({ shell: false, signedIn: true, deferredSsr }).deferred_ssr
      ).toBe(deferredSsr);
    }
  });

  it('passes the beforeSend PII scrub unchanged, nested where Faro puts it', () => {
    for (const shell of [true, false]) {
      for (const signedIn of [true, false]) {
        for (const deferredSsr of ['model-hero', 'model-loader', 'loader', 'none'] as const) {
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
// `pageResult`, and the image / post / user pages), and a static shell's, which has neither key,
// with the page pattern `_app` reads from `router.pathname` on the hard load.
const MODEL = '/models/[id]/[[...slug]]';
const IMAGE = '/images/[imageId]';

describe('hardLoadDeferredSsr', () => {
  it('a model-page hard load in the skip arm with the hero shell is `model-hero`', () => {
    expect(hardLoadDeferredSsr({ deferredSsr: true, shellHero: true }, MODEL)).toBe('model-hero');
  });

  it('a model-page hard load in the skip arm without the hero is `model-loader`', () => {
    expect(hardLoadDeferredSsr({ deferredSsr: true }, MODEL)).toBe('model-loader');
  });

  // The bias this value exists to prevent: an image / post / user page's loading shell must never
  // read as a model-page arm, whatever URL its later CLS/INP beacons carry.
  it('another trial page in the skip arm is `loader`, never a model-page arm', () => {
    expect(hardLoadDeferredSsr({ deferredSsr: true }, IMAGE)).toBe('loader');
    expect(hardLoadDeferredSsr({ deferredSsr: true }, '/posts/[postId]/[[...postSlug]]')).toBe(
      'loader'
    );
    expect(hardLoadDeferredSsr({ deferredSsr: true }, '/user/[username]')).toBe('loader');
    expect(hardLoadDeferredSsr({ deferredSsr: true, shellHero: true }, IMAGE)).toBe('loader');
  });

  it('a full render (`deferredSsr: false`) is `none`, whatever `shellHero` or the route says', () => {
    expect(hardLoadDeferredSsr({ deferredSsr: false }, MODEL)).toBe('none');
    expect(hardLoadDeferredSsr({ deferredSsr: false, shellHero: true }, MODEL)).toBe('none');
    expect(hardLoadDeferredSsr({ deferredSsr: false }, IMAGE)).toBe('none');
  });

  it('a page outside the trials, or a static shell (no keys), is `none`', () => {
    expect(hardLoadDeferredSsr({}, MODEL)).toBe('none');
    expect(hardLoadDeferredSsr({}, '/')).toBe('none');
  });

  it('only the literal `true` counts (pageProps are JSON, never coerced)', () => {
    expect(hardLoadDeferredSsr({ deferredSsr: 'true', shellHero: true }, MODEL)).toBe('none');
    expect(hardLoadDeferredSsr({ deferredSsr: true, shellHero: 'true' }, MODEL)).toBe(
      'model-loader'
    );
  });

  it('names the model page by the same pattern the skip-prefetch trial maps to its flag', () => {
    expect(RUM_MODEL_PAGE_PATHNAME).toBe(MODEL);
    expect(SSR_SKIP_PREFETCH_FLAGS[RUM_MODEL_PAGE_PATHNAME]).toBe('ssrSignedInSkipPrefetch');
  });
});
