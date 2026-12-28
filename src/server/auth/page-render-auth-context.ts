/**
 * The contexts `pageRenderAuthContext` built. Membership is by object identity, so a copy or a spread
 * of one is not marked, and no key on a free-form `req.context` can turn the exemption on.
 */
const pageRenderContexts = new WeakSet<object>();

/**
 * A `req.context` for a session lookup made in-process on behalf of a PAGE render (`_app`'s settings
 * bootstrap). Such a request carries an `/api/` URL it was never sent to, so without this the API half
 * of the preview gate (`getServerAuthSession`) would refuse it and the page would render a refused user
 * as signed out. That user is then sent to `/login`, whose own lookup still sees them signed in and
 * returns them to the page: a redirect loop. The page gate in `_app` decides a page render, so the API
 * gate leaves it alone.
 */
export function pageRenderAuthContext(): Record<string, unknown> {
  const context: Record<string, unknown> = {};
  pageRenderContexts.add(context);
  return context;
}

/** True only for a context object built by `pageRenderAuthContext`. */
export function isPageRenderAuthContext(context: object | undefined): boolean {
  return !!context && pageRenderContexts.has(context);
}
