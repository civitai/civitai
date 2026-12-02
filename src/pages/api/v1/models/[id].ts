import type { NextApiRequest, NextApiResponse } from 'next';
import * as z from 'zod';

import { serveFeedGoForwardRest } from '~/server/trpc/feed-go-forwarder';
import { PublicEndpoint } from '~/server/utils/endpoint-helpers';
import type { BlockScopedNextApiRequest } from '~/server/middleware/block-scope.middleware';
import { withBlockScope } from '~/server/middleware/block-scope.middleware';
import { requestCarriesQueryToken } from '~/server/utils/request-query-token';

// Bound the coerced id to Postgres int4 (the `Model.id` column type, max
// 2147483647). `z.coerce.number()` alone accepts arbitrarily large numeric
// strings (bot/scraper garbage like `853267723675816615`), which would bind to
// the int4 model id and throw a PG "value out of range for type integer" → a raw
// 500. Rejecting them here fails safeParse → the 400 below. `.int().gt(0)` also
// rejects non-integer / non-positive ids.
export const schema = z.object({ id: z.coerce.number().int().gt(0).lte(2147483647) });

/**
 * One public model. The Go feed service computes it (apps/feed-go DESIGN.md §16): the model
 * statement, the per-model caches, the shaping, the Training Data listing, the origin response
 * cache read, the not-found 404 it can decide, the API credential reading (§16.10), the block-app
 * Origin's CORS header (§16.8), the conditional 304 and the response headers. Node's implementation
 * is deleted (§20.7).
 *
 * What reaches this app (a caller that reaches it directly, or a request the Go service hands back
 * before `v1-models-id` is in its `FEED_GO_HANDBACK_OFF`) is forwarded to the Go service's public
 * route with the no-hand-back header (feed-go-forwarder.ts): the same method, path, query and
 * headers, the credential included. An Authorization header goes as sent; a `?token=` stays in the
 * query, as received: Node's handler never read it as a credential (only `PublicEndpoint`'s Vary
 * did), and the Go route decides it the same way with `FEED_GO_V1_BEARER_AUTH` on, so this route is
 * not in FEED_GO_FORWARD_REST_QUERY_TOKEN_ROUTES. The Go service's status, headers and body are
 * written back as they are. A Go service that cannot be reached, a timeout, an answer that is not
 * the route's, or `FEED_GO_PUBLIC_URL` unset is a 503, never a 404. (A request carrying a credential
 * is forwarded without it: below.)
 *
 * Node still answers, before forwarding, what runs ahead of the forward: the app's middleware for
 * `/api/v1/*` (the region policy's 451, the cache headers), `withBlockScope` (the block-app CORS, a
 * block token's 401/403s), `PublicEndpoint` (the route's request metrics, the CORS preflight, Vary)
 * and the id's 400 (this schema), which reads no database.
 *
 * A block-scoped call (`withBlockScope` verified a block JWT or a block's hub OAuth token and bound
 * its claims: approval, scope and rate limits are Node's, as before) is forwarded as the anonymous
 * public request (operator decision 2026-12-01, "Node checks, Go serves"): no Authorization header,
 * no `token` query pair, no Origin. Its body was always the public one: the deleted handler built
 * both with the same builder call (same id, same level), the level read from the region
 * alone; the block branch only skipped the origin cache. So the Go service never sees the block's
 * credential and never needs it. The headers the block path set win over the Go answer's
 * (BLOCK_KEPT_HEADERS; `withBlockScope` also drops any later write of the CORS, Vary and
 * Cache-Control headers it owns).
 *
 * Every other call carrying a credential (an Authorization header of any value, or a non-empty
 * `token` query value: a personal, system, revoked or uncacheable key, a non-block hub OAuth token,
 * a malformed bearer) is forwarded anonymously too, as the coordinator extended the same decision.
 * The deleted handler never used such a credential: `PublicEndpoint` reads no session, and the body
 * was the anonymous one. Only `Vary` followed the credential (`requestCarriesCallerCredentials`), and
 * `PublicEndpoint` has already written it from the original request, so that value is kept over the
 * Go answer's (CREDENTIALED_KEPT_HEADERS). `Cache-Control` is the Go answer's `private, no-store`,
 * which the deleted handler wrote over `PublicEndpoint`'s on every request. Whatever Node does with the
 * credential still runs before the forward: `withBlockScope`'s hub-token read (its `lastUsedAt` write,
 * a suspended app's 401). The route has no per-key rate limit.
 */
async function forwardModel(req: NextApiRequest, res: NextApiResponse) {
  const parsedParams = schema.safeParse(req.query);
  if (!parsedParams.success)
    return res.status(400).json({
      error: z.prettifyError(parsedParams.error) ?? `Invalid id`,
    });
  const blockScoped = !!(req as BlockScopedNextApiRequest).blockClaims;
  const credentialed = req.headers.authorization !== undefined || requestCarriesQueryToken(req);
  await serveFeedGoForwardRest({
    route: 'v1-models-id',
    req,
    res,
    ...(blockScoped
      ? { anonymous: true, keepResponseHeaders: BLOCK_KEPT_HEADERS }
      : credentialed
      ? { anonymous: true, keepResponseHeaders: CREDENTIALED_KEPT_HEADERS }
      : {}),
  });
}

/** What a credentialed, non-block call keeps from the app: the Vary `PublicEndpoint` wrote. */
export const CREDENTIALED_KEPT_HEADERS = ['vary'] as const;

/**
 * The response headers a block-scoped call keeps from the app when the Go answer carries them too:
 * `withBlockScope`'s Cache-Control and block-app CORS (`setBlockCors`, the Expose-Headers included),
 * and the Vary it fixed.
 */
export const BLOCK_KEPT_HEADERS = [
  'cache-control',
  'vary',
  'access-control-allow-origin',
  'access-control-allow-headers',
  'access-control-allow-methods',
  'access-control-expose-headers',
] as const;

const baseHandler = PublicEndpoint(forwardModel);

// App Blocks: allow this route to be called with an RS256 block JWT carrying
// the `models:read:self` scope. When no block JWT is present the call falls
// through to the existing PublicEndpoint path, so legacy callers are unaffected.
/**
 * @ported-to-go feed-go · status: shadow · see ports/manifest.json (id: GET /api/v1/models/[id]).
 * Changing this behaviour? Update apps/feed-go/internal/server/v1models.go, apps/feed-go/internal/v1models/serve.go in the same PR; CI lists every port a PR touches.
 * Generated by `node scripts/ports/generate.mjs` from ports/manifest.json: edit the manifest, not this block.
 */
export default withBlockScope(baseHandler, {
  endpoint: 'model_detail',
  requiredScope: 'models:read:self',
  // DUAL-AUTH: with no block JWT this is a plain PublicEndpoint. A block-scoped call is forwarded
  // exactly as an anonymous one (the same request, its bearer included), so the body a block
  // receives is the Go service's answer to that request, whatever the approval row says: refusing
  // on an unreachable replica would turn that answer into a 503 while removing no exposure at all.
  onApprovalLookupFailure: 'serve',
});
