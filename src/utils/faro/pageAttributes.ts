/**
 * RUM page attributes — tag every Faro RUM beacon of a document with three facts about THAT
 * DOCUMENT'S HARD LOAD, so web-vitals (LCP, CLS, INP, FCP, TTFB) can be split by them:
 *   - `render_mode` = `shell` | `ssr`: the route's cached static shell (see
 *     `~/server/shell/shell-mode`) or the normal per-viewer server render.
 *   - `viewer` = `signed-in` | `anon`: whether the hard load was made with a session. No
 *     identity — only the two literals.
 *   - `deferred_ssr` = `hero` | `loader` | `none`: whether the server rendered the page's content
 *     as a loading shell (the `skip` arm of an `ssrSignedInSkipPrefetch*` trial, see
 *     `~/server/utils/ssr-skip-prefetch`), and if so which one. `hero` is the model page's
 *     above-the-fold shell (`ssrModelShellHero`, which only acts in that arm); `loader` is any
 *     other loading shell; `none` is a full render, or a request outside the trials.
 *
 * WHY NOT SESSION ATTRIBUTES (like experimentFlags.ts / geoAttributes.ts):
 *   1. A Faro session spans many hard loads, and a RESUMED session keeps the attributes STORED
 *      at its creation over the ones passed to `initializeFaro` (web-sdk `SessionInstrumentation`
 *      `createInitialSession`: stored attributes are merged last). Each can differ per hard
 *      load, so as session attributes they would carry the FIRST load's values for the whole tab.
 *   2. None may be derived from feature flags or the session as the client sees it at init. A
 *      shell render is one HTML for every viewer, seeded with flags evaluated with no user and no
 *      session; the viewer's real ones only arrive with the page data. The inputs are what `_app`
 *      knows about THIS document at its first render, frozen there:
 *      - `shell`: the shell-only `pageProps.shell` marker (`bootedShell`).
 *      - `deferredSsr`: the hard load's `pageProps.deferredSsr` and `pageProps.shellHero`, which
 *        only getServerSideProps sets (a static shell's pageProps carry neither, so it is `none`).
 *      - `signedIn`: the hard load's `pageProps.session` or `pageProps.hasAuthCookie`. A full
 *        render sets `hasAuthCookie` only when the session lookup failed with a cookie present
 *        (not known to be anonymous). A shell is only ever served to a request carrying a session
 *        cookie (`shellRefusal` → `no-session-cookie`) and its pageProps say `hasAuthCookie: true`,
 *        so every shell load is `signed-in`; a dead cookie's page data answers 404 and the page
 *        reloads as a full render, which is a new document with its own value. Before that reload
 *        the shell pauses Faro (`~/utils/faro/pauseRum`), so the abandoned shell document sends
 *        no further beacons.
 *
 * MECHANISM + THE LOKI FIELDS IT PRODUCES:
 *   - Passed to `initializeFaro` as `pageTracking.page.attributes`. The web-sdk's page meta getter
 *     re-evaluates on every beacon as `{ url: location.href, ...initialPageMeta }`, so the URL
 *     stays live while the attributes ride on `meta.page.attributes` of every beacon from init
 *     onward (before any web-vitals beacon: the instrumentations start during init).
 *     (`faro.api.setPage(object)` is NOT used: it replaces the whole page meta, freezing the URL.)
 *   - Alloy's `faro.receiver` maps page meta with prefix `page_` and its `attributes` with prefix
 *     `attr_`, so these land as the logfmt fields **`page_attr_render_mode`** and
 *     **`page_attr_viewer`** and **`page_attr_deferred_ssr`**.
 *
 * SCOPE: one value per DOCUMENT, unchanged by client-side navigations. That is deliberate: the
 * web-vitals library measures the hard-loaded document, not a route — CLS and INP are reported
 * when the page is hidden (again on each later hide, and anew after a bfcache restore), covering
 * every client-side navigation the document went through, and the page URL on such a beacon is
 * wherever the user was at that moment. Re-tagging on navigation would file a shell document's
 * CLS/INP under `ssr`. Read the fields as "this beacon comes from a
 * document whose hard load was …", not as facts about the current route or session.
 *
 * PII/SAFETY: seven literal values, nothing user-identifying; they match none of the `deepRedact`
 * patterns, so they pass the `beforeSend` scrub unchanged (pinned in the unit test).
 *
 * PURE + unit-tested (`__tests__/pageAttributes.test.ts`).
 */

/** Whether the hard load was made with a session, from its pageProps (see the header). */
export function isHardLoadSignedIn(pageProps: { session?: unknown; hasAuthCookie?: boolean }) {
  return !!pageProps.session || pageProps.hasAuthCookie === true;
}

export type RumDeferredSsr = 'hero' | 'loader' | 'none';

/** Which loading shell, if any, the hard load's server render used, from its pageProps (see the header). */
export function hardLoadDeferredSsr(pageProps: {
  deferredSsr?: unknown;
  shellHero?: unknown;
}): RumDeferredSsr {
  if (pageProps.deferredSsr !== true) return 'none';
  return pageProps.shellHero === true ? 'hero' : 'loader';
}

export function buildRumPageAttributes({
  shell,
  signedIn,
  deferredSsr,
}: {
  shell: boolean;
  signedIn: boolean;
  deferredSsr: RumDeferredSsr;
}): { render_mode: 'shell' | 'ssr'; viewer: 'signed-in' | 'anon'; deferred_ssr: RumDeferredSsr } {
  return {
    render_mode: shell ? 'shell' : 'ssr',
    viewer: signedIn ? 'signed-in' : 'anon',
    deferred_ssr: deferredSsr,
  };
}
