import { createHash } from 'crypto';
import { isNextDataRequest } from '~/server/utils/next-data-request';

/**
 * Same-URL reload-loop guard: the counting and the decision, with no I/O.
 *
 * WHY: a client stuck re-requesting ONE page's HTML (a browser extension, a reload loop) costs a full
 * server render per request, for as long as it runs, and nothing else limits it. A person never
 * loads one URL more than a few times a second for half a minute, so that shape is answered with a
 * 429 before the page's data work runs. The wiring (Redis, the flag, the metric, the response) is
 * `~/server/utils/ssr-loop-guard.server`; `_app.getInitialProps` calls it.
 *
 * THRESHOLD: a viewer is tripped on a URL when `SSR_LOOP_TRIP_WINDOWS` consecutive fixed windows
 * each counted more renders of it than the viewer's per-window maximum. An anonymous viewer gets
 * twice the signed-in maximum, because an address and user agent can be shared by many people. The
 * check also looks back past the current window, so a loop that keeps going stays tripped from the
 * first request of each new window.
 */

export const SSR_LOOP_WINDOW_SECONDS = 10;
export const SSR_LOOP_MAX_PER_WINDOW_SIGNED_IN = 30;
export const SSR_LOOP_MAX_PER_WINDOW_ANON = 2 * SSR_LOOP_MAX_PER_WINDOW_SIGNED_IN;
export const SSR_LOOP_TRIP_WINDOWS = 3;
/** Covers the current window plus the three it is read with, with room to spare. */
export const SSR_LOOP_KEY_TTL_SECONDS = 60;
export const SSR_LOOP_RETRY_AFTER_SECONDS = 30;

/** The aligned window `nowMs` falls in. */
export function ssrLoopWindowIndex(nowMs: number): number {
  return Math.floor(nowMs / 1000 / SSR_LOOP_WINDOW_SECONDS);
}

/**
 * Whether the viewer is tripped, from this render's window count (`counts[0]`, including this
 * render) and the three windows before it (`counts[1..3]`, newest first). Tripped when any
 * `SSR_LOOP_TRIP_WINDOWS` consecutive windows among them each exceed `maxPerWindow`.
 */
export function isSsrLoopTripped(counts: readonly number[], maxPerWindow: number): boolean {
  const over = counts.map((count) => count > maxPerWindow);
  for (let start = 0; start + SSR_LOOP_TRIP_WINDOWS <= over.length; start++) {
    if (over.slice(start, start + SSR_LOOP_TRIP_WINDOWS).every(Boolean)) return true;
  }
  return false;
}

/**
 * The page URL as the counter sees it: the path as requested, and the query parameters sorted by
 * name (values of a repeated name keep their order), so `?a=1&b=2` and `?b=2&a=1` count together.
 */
export function normalizeSsrLoopUrl(url: string): string {
  const hash = url.indexOf('#');
  const bare = hash === -1 ? url : url.slice(0, hash);
  const q = bare.indexOf('?');
  if (q === -1) return bare;
  const params = new URLSearchParams(bare.slice(q + 1));
  params.sort();
  const query = params.toString();
  return query ? `${bare.slice(0, q)}?${query}` : bare.slice(0, q);
}

function shortHash(value: string): string {
  return createHash('sha1').update(value).digest('base64url').slice(0, 16);
}

/** The client IP label `resolveClientIp` returns when no address resolves. */
const UNRESOLVED_IP = 'unknown';

/**
 * Who the count belongs to: the signed-in user, else the client IP plus a hash of the user agent.
 * The user agent narrows an IP that many people share (a carrier NAT, an office) to one client
 * kind; a looping client sends the same one every time. `null` (not counted) for an anonymous
 * request with no resolvable address: every such request would share one bucket.
 */
export function ssrLoopSubject({
  userId,
  ip,
  userAgent,
}: {
  userId?: number | null;
  ip: string | null | undefined;
  userAgent: string | null | undefined;
}): string | null {
  if (typeof userId === 'number' && Number.isInteger(userId) && userId > 0) return `u:${userId}`;
  if (!ip || ip === UNRESOLVED_IP) return null;
  return `a:${ip}:${shortHash(userAgent ?? '')}`;
}

/** Whether a subject from `ssrLoopSubject` is a signed-in viewer. */
export function isSignedInSsrLoopSubject(subject: string): boolean {
  return subject.startsWith('u:');
}

/** The per-window maximum for a subject: anonymous subjects get twice the signed-in one. */
export function ssrLoopMaxPerWindow(subject: string): number {
  return isSignedInSsrLoopSubject(subject)
    ? SSR_LOOP_MAX_PER_WINDOW_SIGNED_IN
    : SSR_LOOP_MAX_PER_WINDOW_ANON;
}

/**
 * The window key for one subject and URL. The `{…}` hash tag puts every window of one subject and
 * URL on one cluster slot, so one MULTI can count the current window and read the others.
 */
export function ssrLoopKey(prefix: string, subject: string, url: string, window: number): string {
  return `${prefix}:{${subject}|${shortHash(normalizeSsrLoopUrl(url))}}:${window}`;
}

type GuardRequest = {
  method?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
};

/**
 * Page routes (`ctx.pathname`) that define their OWN `getServerSideProps` rather than building it
 * with `createServerSideProps`. Next still calls a page's getServerSideProps after `_app` has sent
 * the 429, and only `createServerSideProps` knows to skip its work then: one of these would run its
 * whole data fetch for nothing, or throw on a header write to the sent response (a redirect, a
 * Cache-Control) and re-render through `/_error`. So the guard never counts them.
 *
 * Pages with NO getServerSideProps are counted: Next calls nothing of theirs after `_app` and renders
 * nothing for a sent response.
 *
 * 🔴 Pinned by `src/server/utils/__tests__/ssr-loop-guard-unshielded-routes.ledger.test.ts`, which scans
 * `src/pages` and fails when this set and the pages disagree in either direction.
 */
export const SSR_LOOP_UNSHIELDED_ROUTES: ReadonlySet<string> = new Set([
  '/comics/project/[id]/chapter/[chapterPosition]',
  '/comments/v2/[id]',
  '/dev/sticker-treatments',
  '/gift-cards',
  '/leaving',
  '/moderator/[...slug]',
  '/robots.txt',
  '/search/by-image',
  '/sitemap-articles.xml',
  '/sitemap-models.xml',
  '/sitemap-pages.xml',
  '/sitemap.xml',
  '/user-link/[userId]',
  '/user/remix-submissions',
  '/user/sticker-placements',
  '/verify-email',
]);

/**
 * Whether `_app` may answer a request 429 and have the page skip its work: a full-page GET render,
 * not a client-side navigation's `/_next/data` request, of a page not in
 * `SSR_LOOP_UNSHIELDED_ROUTES`. Shared by every guard that answers a page from `_app` (this one and
 * the crawler budget, `~/server/utils/crawler-budget.server`).
 */
export function isShieldablePageRender(req: GuardRequest, pathname: string) {
  if (req.method !== 'GET') return false;
  if (SSR_LOOP_UNSHIELDED_ROUTES.has(pathname)) return false;
  if (isNextDataRequest(req)) return false;
  return true;
}

/**
 * Whether a request is a full-page HTML render the guard counts. Only page renders reach `_app`
 * (API routes, tRPC and static files never do), so what is left to refuse is a verified crawler
 * (the bot cache answers most of them before a render) and anything `isShieldablePageRender`
 * refuses.
 */
export function isSsrLoopCandidate(
  req: GuardRequest,
  { verifiedBot, pathname }: { verifiedBot: boolean; pathname: string }
) {
  if (verifiedBot) return false;
  return isShieldablePageRender(req, pathname);
}

/**
 * Counts one render in the current window and returns that window's count followed by the three
 * windows before it, newest first. Any throw is a store failure.
 */
export type SsrLoopCounter = (current: string, previous: readonly string[]) => Promise<number[]>;

export type SsrLoopVerdict = 'pass' | 'tripped' | 'failed-open';

/**
 * Count this render and decide. FAILS OPEN: a store error, a timeout surfaced as a throw, or a reply
 * that is not a count answers `failed-open`, which the caller serves like `pass`.
 */
export async function checkSsrLoop({
  prefix,
  subject,
  url,
  nowMs,
  count,
}: {
  prefix: string;
  subject: string;
  url: string;
  nowMs: number;
  count: SsrLoopCounter;
}): Promise<SsrLoopVerdict> {
  const window = ssrLoopWindowIndex(nowMs);
  const current = ssrLoopKey(prefix, subject, url, window);
  const previous = [1, 2, 3].map((back) => ssrLoopKey(prefix, subject, url, window - back));
  let counts: number[];
  try {
    counts = await count(current, previous);
  } catch {
    return 'failed-open';
  }
  if (
    !Array.isArray(counts) ||
    counts.length !== 4 ||
    !counts.every((c) => Number.isFinite(c)) ||
    counts[0]! < 1
  ) {
    return 'failed-open';
  }
  return isSsrLoopTripped(counts, ssrLoopMaxPerWindow(subject)) ? 'tripped' : 'pass';
}

/**
 * Parses the reply of `MULTI INCR current; EXPIRE current; GET prev1; GET prev2; GET prev3`. A
 * missing previous window is 0; anything else that is not a count is NaN, which fails open.
 */
export function parseSsrLoopReply(reply: unknown): number[] {
  if (!Array.isArray(reply) || reply.length !== 5) return [];
  const current = Number(reply[0]);
  const previous = reply.slice(2).map((value) => (value === null ? 0 : Number(value)));
  return [current, ...previous];
}
