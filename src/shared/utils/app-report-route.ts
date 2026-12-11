/**
 * The app route a frame report carries: the app-relative path the host had on screen when the
 * viewer reported the app (the host knows the app's route, not which document is showing). It is
 * stored as the final `App route: /…` line of the report's `details` and shown to moderators as
 * plain text, never as a link.
 *
 * Client-safe (no imports), so the chrome and the report schema apply the same rule.
 */

/** Same bound as the feedback diagnostics' `appRoute`. */
export const APP_REPORT_ROUTE_MAX = 200;

/** The label of the route line. A reporter's own line starting with it is dropped. */
export const APP_REPORT_ROUTE_LABEL = 'App route:';

// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/;

/** The path without its query string or fragment. */
export function stripAppRouteQuery(route: string): string {
  return route.split(/[?#]/, 1)[0];
}

/**
 * Is this a route the report may carry: one leading `/`, no `//` anywhere (so it cannot read as a
 * protocol-relative URL), no backslash (browsers read `/\host` as `//host`), no scheme, no query
 * or fragment, and no control, zero-width or bidi characters. The length bound is the schema's
 * (`appReportRouteSchema`, on the raw value) and the client's (`appRelativeRoute` clamps).
 */
export function isSafeAppReportRoute(route: string): boolean {
  if (!route.startsWith('/') || route.includes('//') || route.includes('\\')) return false;
  // A scheme (`https://…`, `javascript:…`) fails the leading `/`, and `/https://…` the `//`.
  return !/[?#]/.test(route) && !UNSAFE.test(route);
}

const ROUTE_LINE = /^\s*app route:/i;

/**
 * The report's `details`: the reporter's text with every line that starts `App route:` removed
 * (so a reporter cannot forge the host's line), then the host's route as the final line. Returns
 * `undefined` when nothing is left.
 */
export function composeFrameReportDetails(
  details: string | undefined,
  appRoute: string | undefined
): string | undefined {
  const own = (details ?? '')
    .split('\n')
    .filter((line) => !ROUTE_LINE.test(line))
    .join('\n')
    .trim();
  const lines = [own, appRoute ? `${APP_REPORT_ROUTE_LABEL} ${appRoute}` : ''].filter(Boolean);
  return lines.length ? lines.join('\n') : undefined;
}
