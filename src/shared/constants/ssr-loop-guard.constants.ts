/**
 * Set on the page request by `_app.getInitialProps` once the same-URL loop guard
 * (`~/server/utils/ssr-loop-guard.server`) has counted it: `'tripped'` when it answered 429, else
 * `'counted'`. The crawler budget (`~/server/utils/crawler-budget.server`) marks its 429 `'tripped'`
 * too. `_app` runs again on the same request for a `notFound` or an error page, and must not
 * count it twice; `createServerSideProps` skips the page's data work for `'tripped'`. Here rather
 * than in `~/server` so `_app` and every page need no server import to read it.
 */
export const SSR_LOOP_REQ_KEY = 'civSsrLoopGuard';

export type SsrLoopReqMark = 'counted' | 'tripped';
