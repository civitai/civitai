import client from 'prom-client';
import type { Counter } from 'prom-client';
import { getCookies } from 'cookies-next';
import {
  PROM_PREFIX,
  instrumentationRegistry,
  registerInstrumentationMetric,
} from '@civitai/telemetry/client';
import { ANNOUNCEMENTS_DISMISSED_COOKIE } from '~/components/Announcements/announcements-dismissed-cookie';
import { CONSENT_COOKIE } from '~/components/Consent/consent.utils';
import { requestPath } from '~/server/shell/shell-canonical';
import type { ShellRoutePattern } from '~/server/shell/shell-mode';
import { carriesShellSessionCookie, SHELL_ROUTES } from '~/server/shell/shell-mode';
import { TRPC_POOL_COOKIE } from '~/server/trpc/trpc-pool-cookie';
import {
  automatedAgentFamily,
  isAutomatedUserAgent,
} from '~/server/utils/bot-detection/automated-agent';
import { parseVerifiedBotHeader, VERIFIED_BOT_HEADER } from '~/server/utils/bot-detection/header';
import { isNextDataRequest } from '~/server/utils/next-data-request';
import { NAV_BANNERS_DISMISSED_COOKIE } from '~/shared/constants/nav-banner.constants';
import { APPS_RAIL_COOKIE, LAST_HUB_COOKIE } from '~/shared/utils/cookies';

/**
 * MEASURE ONLY. How many signed-out full HTML renders of the static-shell routes could be served
 * the shell if shells were opened to signed-out visitors. Counted beside `page_render_total`, once
 * per HTML document, and only for a request that:
 * - rendered a `SHELL_ROUTES` route, on a page path that route's shell serves;
 * - carries no session cookie (read as the shell decision reads it);
 * - is not a verified bot.
 *
 * A shell is one cached HTML per route, so only a browser that already loaded the app could ever
 * be served it from a hard load; a first visit needs the full render. `returning` approximates
 * that: whether the request carries a cookie in `RETURNING_VISITOR_COOKIES`.
 */
export const ANON_SHELL_REACH_METRIC = PROM_PREFIX + 'anon_shell_reach_total';

/**
 * First-party cookies that only a browser which has loaded a civitai page before can carry.
 *
 * `_ga` is the one written on an ordinary first visit: the analytics tag `_app` renders on every
 * page (`~/providers/GoogleAnalytics`) sets it on our registrable domain from the browser, so the
 * first document request never carries it and later ones do. It is missing where the tag is
 * blocked or not yet consented to, so the rest are the cookies the app's own code writes on
 * specific interactions; each still proves an earlier page load.
 *
 * Edge-set cookies are left out on purpose: the edge sets them on a first RESPONSE, for any client
 * that keeps cookies, before any page has run in a browser. So `returning=true` is a LOWER bound
 * on returning visitors.
 */
export const RETURNING_VISITOR_COOKIES: ReadonlySet<string> = new Set([
  '_ga',
  CONSENT_COOKIE,
  // `~/providers/BrowserSettingsProvider`
  'showEventCosmetics',
  'eventPointPops',
  'disableHidden',
  // `~/components/Referrals/ReferralsProvider`
  'ref_code',
  'ref_source',
  'ref_landing_page',
  NAV_BANNERS_DISMISSED_COOKIE,
  ANNOUNCEMENTS_DISMISSED_COOKIE,
  APPS_RAIL_COOKIE,
  LAST_HUB_COOKIE,
  TRPC_POOL_COOKIE,
  ...Object.values(SHELL_ROUTES).map((route) => route.cookie),
]);

type Labels = 'route' | 'returning' | 'automated' | 'agent' | 'cookie_shell';

function anonShellReachCounter(): Counter<Labels> {
  return registerInstrumentationMetric(
    ANON_SHELL_REACH_METRIC,
    () =>
      new client.Counter({
        name: ANON_SHELL_REACH_METRIC,
        help:
          'Measure only: signed-out HTML renders of a static-shell route (no session cookie, not ' +
          'a verified bot, on a page path the shell serves, judged on the rendered URL), counted ' +
          'once per document. An upper bound on shell reach: the other per-request refusals in ' +
          'shellRefusal are not applied. returning ' +
          'is whether the request carries a first-party cookie only an earlier page load sets ' +
          '(a lower bound); automated is the User-Agent test; agent is the self-declared crawler ' +
          'family when automated (a fixed list, else other; none when not automated); ' +
          'cookie_shell is whether the ' +
          "route's shell cookie is present",
        labelNames: ['route', 'returning', 'automated', 'agent', 'cookie_shell'] as const,
        registers: [instrumentationRegistry],
      })
  );
}

type RenderRequest = {
  url?: string;
  headers: Record<string, string | string[] | undefined>;
};

/**
 * The labels a render counts under, or `null` when it does not count. Exported so its tests can
 * read it as a function of the request, with no module mocked.
 */
export function anonShellReachLabels(
  pathname: string,
  req: RenderRequest
): Record<Labels, string> | null {
  if (!(pathname in SHELL_ROUTES)) return null;
  const route = SHELL_ROUTES[pathname as ShellRoutePattern];
  if (route.pagePath && !route.pagePath.test(requestPath(req.url))) return null;
  if (isNextDataRequest(req)) return null;
  if (parseVerifiedBotHeader(req.headers[VERIFIED_BOT_HEADER])) return null;
  const host = typeof req.headers.host === 'string' ? req.headers.host : undefined;
  const cookies = getCookies({ req: req as never }) as Partial<Record<string, string>>;
  if (carriesShellSessionCookie(cookies, host)) return null;
  const names = Object.keys(cookies);
  return {
    route: pathname,
    returning: String(names.some((name) => RETURNING_VISITOR_COOKIES.has(name))),
    automated: String(isAutomatedUserAgent(req.headers['user-agent'])),
    agent: automatedAgentFamily(req.headers['user-agent']),
    cookie_shell: String(cookies[route.cookie] !== undefined),
  };
}

export function recordAnonShellReach(pathname: string, req: RenderRequest) {
  try {
    const labels = anonShellReachLabels(pathname, req);
    if (labels) anonShellReachCounter().inc(labels);
  } catch {
    // Metrics must never fail the request they observe.
  }
}
