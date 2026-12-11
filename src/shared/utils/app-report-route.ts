/**
 * The app route a frame report carries: the app-relative path the host had on screen when the
 * viewer reported the app (the host knows the app's route, not which document is showing). It is
 * stored as the final `App route: /…` line of the report's `details` and shown to moderators as
 * plain text, never as a link.
 *
 * Client-safe, so the chrome and the report schema apply the same rule.
 */
import {
  APP_FEEDBACK_APP_ROUTE_MAX,
  APP_FEEDBACK_UNSAFE_CHARS,
} from '~/server/schema/app-feedback.schema';

/** The feedback diagnostics' `appRoute` bound: one limit for the route on both paths. */
export const APP_REPORT_ROUTE_MAX = APP_FEEDBACK_APP_ROUTE_MAX;

/** The label of the route line. A reporter's own line starting with it is dropped. */
export const APP_REPORT_ROUTE_LABEL = 'App route:';

/** The feedback schema's control, zero-width and bidi set, without its `g` flag (no lastIndex). */
const UNSAFE = new RegExp(APP_FEEDBACK_UNSAFE_CHARS.source);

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
 * (so a reporter cannot forge the host's line), then the host's route as the final line, the whole
 * at most `max` characters. When it would not fit, the reporter's text is cut, never the route
 * line. Returns `undefined` when nothing is left.
 */
export function composeFrameReportDetails(
  details: string | undefined,
  appRoute: string | undefined,
  max: number
): string | undefined {
  const own = (details ?? '')
    .split('\n')
    .filter((line) => !ROUTE_LINE.test(line))
    .join('\n')
    .trim();
  const routeLine = appRoute ? `${APP_REPORT_ROUTE_LABEL} ${appRoute}` : '';
  const room = routeLine ? max - routeLine.length - 1 : max;
  const kept = own.length > room ? clampUnits(own, Math.max(room, 0)).trimEnd() : own;
  const lines = [kept, routeLine].filter(Boolean);
  return lines.length ? lines.join('\n') : undefined;
}

/** At most `max` UTF-16 units, never ending on half of a surrogate pair. */
function clampUnits(text: string, max: number): string {
  const cut = text.slice(0, max);
  return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut;
}
