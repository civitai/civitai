const PAGE_RENDER = 'pageRender';

/**
 * A `req.context` for a session lookup made in-process on behalf of a PAGE render (`_app`'s settings
 * bootstrap). Such a request carries an `/api/` URL it was never sent to, so without this the API half
 * of the preview gate (`getServerAuthSession`) would refuse it and the page would render a refused user
 * as signed out. That user is then sent to `/login`, whose own lookup still sees them signed in and
 * returns them to the page: a redirect loop. The page gate in `_app` decides a page render, so the API
 * gate leaves it alone.
 */
export function pageRenderAuthContext(): Record<string, unknown> {
  return { [PAGE_RENDER]: true };
}

/** True for a context built by `pageRenderAuthContext`. */
export function isPageRenderAuthContext(context: Record<string, unknown> | undefined): boolean {
  return context?.[PAGE_RENDER] === true;
}
