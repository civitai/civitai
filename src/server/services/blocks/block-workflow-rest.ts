import type { NextApiRequest, NextApiResponse } from 'next';

import { Tracker } from '~/server/clickhouse/client';
import type { Context } from '~/server/createContext';
import type { blocksRouter } from '~/server/routers/blocks.router';
import { getFeatureFlagsLazy } from '~/server/services/feature-flags.service';
import { blockBearerToken } from '~/server/utils/block-bearer';
import { resolveClientIpOrNull } from '~/server/utils/client-ip';
import { getRequestDomainColor } from '~/server/utils/server-domain';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import type { SessionUser } from '~/types/session';

/**
 * The delegation seam for `/api/v1/blocks/workflows/*` — the REST twins of the
 * five workflow procedures on the postMessage bridge (`blocks.submitWorkflow`,
 * `estimateWorkflow`, `pollWorkflow`, `cancelWorkflow`, `queryAppWorkflows`). The
 * exact set is pinned by `block-workflow-caller.procedure-ledger.test.ts`.
 *
 * 🔴 IT DELEGATES TO THE PROCEDURE ITSELF, NOT TO A COPY OF ITS BODY, and that is
 * the entire security argument for this surface. `blocks.submitWorkflow` is ~1100
 * lines of money path: the per-call `buzzBudget` gate, the per-user daily Buzz
 * reservation, the viewer's own per-app consent budget, the per-app aggregate
 * spend + velocity cap (G8), the dev-tunnel session backstop, the gen-idempotency
 * claim, the maturity clamp derived from the token's server-minted ceiling, the
 * registered-step denylist, `getOrchestratorToken`, the `app-block:<appId>`
 * workflow tag, the author-fee quote/charge/reversal and the spend-attribution
 * row. A REST twin that re-spelled ANY of that would be a second copy of one
 * security decision, wrong at some of the sites, and wrong silently — the shape
 * `assertBlockWorkflowTaggedForApp`'s own docblock records as having been five
 * open-coded copies. There is exactly one spelling and both transports run it.
 *
 * WHY A tRPC CALLER RATHER THAN AN EXTRACTED FUNCTION, since the shared-storage
 * REST pair (#5054 / #5055) set the other precedent. There the six procedure
 * BODIES moved out into exported bearer-token-taking functions, which was right:
 * they are short, they take no `ctx`, and the move was reviewable line by line.
 * These five are not that. `submitWorkflow` alone is longer than the whole
 * `apps-shared` write surface, it is the highest-blast-radius resolver in the
 * repo, and it reads `ctx`. Moving it would put a 2,000-line diff on a money path
 * whose review budget is better spent elsewhere — and, worse, an extracted
 * function SKIPS `publicProcedure`'s middleware chain, which the bridge call
 * really does run through. Calling the procedure keeps both transports on the
 * same chain instead of introducing a divergence in the name of avoiding one.
 *
 * 🔴 THE CALLER IS BUILT OVER `blocksRouter`, NOT `appRouter`. `publicApiContext2`
 * is the established in-repo way to reach tRPC from a REST route and would have
 * worked, but it pulls the entire application router (~870 procedures, `lazy`) in
 * behind one import. This narrows the graph to the one router whose procedures we
 * call, which is also what keeps the import-time cost off the route modules that
 * `scoped-endpoints-cors-wiring.test.ts` evaluates.
 *
 * KNOWN, STATED DIVERGENCES from the page-host bridge call, neither of which
 * reaches any control above:
 *   1. There is no browser session. `ctx.user` is built from the token's own
 *      verified subject (`blockFliptUser`, below: `id` + `isModerator` only, and
 *      `undefined` for an anon subject) so that Flipt targets the real viewer,
 *      and `apiKeyId` is unset. The five resolvers do not read `ctx.user` — every
 *      viewer binding is `parseSubjectUserId(claims.sub)` off the VERIFIED token.
 *      🔴 Because `ctx.user` here is derived from the token, a procedure that
 *      requires a real browser session and checks it against the token subject
 *      must never be called through this helper: these procedures require a real
 *      browser session; this helper has none. The ledger test above enforces it.
 *   2. `applyDomainFeature` clamps a `browsingLevel` on the raw input depending on
 *      whether `ctx.user` is set (see 1). None of the five input schemas has that
 *      field (zod strips it) and none of the five resolvers reads it — the
 *      maturity ceiling comes from `resolveBlockMaturity(claims)`, i.e. the
 *      token's server-minted claim, never a request field or the request domain.
 */

/**
 * The raw Bearer block JWT. `withBlockScope` has ALREADY verified this exact
 * string (signature + kid, iss/aud/exp, max-age, claim shape, per-instance
 * revocation, the app's approved status and the `ai:write:budgeted` scope) before
 * the handler runs; re-reading the header hands the SAME string to the procedure,
 * which verifies it again on its own terms.
 *
 * 🔴 THE SECOND VERIFICATION IS THE POINT, NOT WASTE. `authorizeBlockBridgeToken`
 * is the procedure's own fail-closed gate, and it must keep running here for the
 * same reason it runs for the bridge: the route is an adapter, and an adapter that
 * disarmed a gate because "the middleware already did it" is how a control ends up
 * depending on its caller. Cost is one ES256 verify, one Redis revocation read and
 * one replica `appBlock` lookup — the price of the two transports being one path.
 *
 * The header parsing itself now lives in `~/server/utils/block-bearer`, shared
 * with the `/app-storage/*` routes. This wrapper is kept only so the five
 * workflow route modules' imports and this docblock stay where reviewers expect
 * them; it adds no behaviour of its own.
 */
export function blockWorkflowBearer(req: NextApiRequest): string {
  return blockBearerToken(req);
}

/**
 * Memoized caller factory. Built on FIRST USE from a dynamic import so that
 * importing a workflow route module does not drag `blocks.router.ts` (and its
 * transitive service graph) into module-eval — which both keeps the route's cold
 * start honest and keeps `scoped-endpoints-cors-wiring.test.ts`, which imports
 * every scoped route purely to capture its options literal, from having to mock
 * the router's entire dependency set.
 */
// 🔴 TYPED, not `(ctx: unknown) => unknown`. Everything is assignable to `unknown`,
// so the previous signature checked the context literal below against
// NOTHING — unlike `publicApiContext2`, which hands its literal to a correctly-typed
// `createCaller` and fails to build when `Context` gains a required field. This file
// asserts it "mirrors publicApiContext2 field for field"; that claim needs a guard,
// and the type IS the guard. `Context` is type-only here, so naming it does not undo
// the dynamic import below.
let callerFactory: ((ctx: Context) => BlocksCaller) | null = null;

async function getCallerFactory() {
  if (!callerFactory) {
    const [{ createCallerFactory }, { blocksRouter }] = await Promise.all([
      import('~/server/trpc'),
      import('~/server/routers/blocks.router'),
    ]);
    callerFactory = createCallerFactory(blocksRouter);
  }
  return callerFactory;
}

// Type-only (erased at runtime), so naming the router here does NOT undo the
// dynamic import above.
type BlocksCaller = ReturnType<typeof blocksRouter.createCaller>;

/**
 * The Flipt-targeting user for this request, built from the token's VERIFIED subject.
 *
 * 🔴 WHY THIS EXISTS, and it is a REPRODUCED defect rather than a theoretical one.
 * `ctx.user` was `undefined` on this transport, so `getFeatureFlagsLazy({ req })` alone
 * made `buildFliptContext` emit `{ isLoggedIn: 'false' }` — no `userId`, no
 * `isModerator`. Flipt segments match on CONTEXT properties, so every segment missed and
 * every segment-gated flag fell back to its `enabled` default, while the bridge — same
 * viewer, same action — evaluated with a real context.
 *
 * MEASURED against production Flipt (namespace `default`, flag `wildcards`), four arms:
 *   empty context                  -> enabled=false, DEFAULT, segments=[]
 *   isModerator=true               -> enabled=true,  MATCH,   segments=["moderators"]
 *   listed tester id, non-mod      -> enabled=true,  MATCH,   segments=["testers"]
 *   ordinary viewer (the CONTROL)  -> enabled=false, DEFAULT, segments=[]
 * The control is what bounds it: an ordinary viewer got the same answer on both
 * transports, so the divergence was confined to moderators and listed testers — who are
 * also the population most likely to try a new REST surface first. For `wildcards` the
 * consequence was a REFUSED generation (`resolveCanGenerateForVersions` empties
 * `wildcardVersionIds`, then `assertViewerCanGeneratePageResources` throws).
 *
 * 🔴 WHAT THIS FIXES, AND WHAT IT DOES NOT — stated as counts so it is checkable.
 * Threading `userId` + `isModerator` covers the **96** flags gated on the `moderators`
 * (46) and `testers` (50) segments, `wildcards` among them. It does NOT cover the **5**
 * flags on `early-adopters` (4) and `members` (1, `anima-training`): `tier` and
 * `isEarlyAdopter` are DERIVED, not columns on `User`, so supplying them means a
 * subscription lookup this seam deliberately does not do. Those five still evaluate as
 * `tier: 'free'` / `isMember: 'false'` / `isEarlyAdopter: 'false'` here. If one of them
 * ever gates a block-reachable path, widen this — do not assume it is already covered.
 *
 * `appBuilderApproved` IS supplied: it gates the App Blocks builder flags (the
 * `app-builder-approved` segment) through a relation select over the approved
 * `AppAccessRequest` rows on the same `getUserById` call, the same predicate the auth hub's
 * session producer applies. That select is NOT free: the schema enables no `relationJoins`
 * preview feature, so Prisma runs the nested select as a separate query (one indexed
 * `take: 1` lookup) after the `User` read.
 *
 * Cost: one `getUserById` per request, which is two queries with the relation select. The
 * two spend procedures hydrate the same user again internally, so on submit/estimate this
 * is a second read of a row that is already being fetched; accepted rather than plumbed
 * through, because the alternative couples this seam to the procedures' internals.
 */
async function blockFliptUser(req: NextApiRequest): Promise<SessionUser | undefined> {
  const claims = (req as { blockClaims?: { sub?: string } }).blockClaims;
  if (!claims?.sub) return undefined;
  const [{ parseSubjectUserId }, { getUserById }] = await Promise.all([
    import('~/server/middleware/block-scope.middleware'),
    import('~/server/services/user.service'),
  ]);
  const userId = parseSubjectUserId(claims.sub);
  // Anon subjects have no user id — `{ isLoggedIn: 'false' }` is then CORRECT, and is
  // what the bridge produces for the same caller.
  if (userId == null) return undefined;
  const row = await getUserById({
    id: userId,
    select: {
      id: true,
      isModerator: true,
      appAccessRequests: { where: { status: 'approved' }, select: { id: true }, take: 1 },
    },
  });
  if (!row) return undefined;
  const { appAccessRequests, ...user } = row;
  // `?.`: a row without the relation (a partial stub) reads as not approved rather than a 500.
  return {
    ...user,
    appBuilderApproved: (appAccessRequests?.length ?? 0) > 0,
  } as unknown as SessionUser;
}

/**
 * A `blocksRouter` caller bound to this request. The context mirrors
 * `publicApiContext2` field for field — deliberately, so the one server-to-server
 * tRPC context shape in this repo stays one shape — EXCEPT `user`, which this transport
 * now populates from the verified token so Flipt targets the real viewer. See
 * `blockFliptUser` for what that covers and what it does not.
 */
export async function blockWorkflowCaller(
  req: NextApiRequest,
  res: NextApiResponse
): Promise<BlocksCaller> {
  const [factory, fliptUser] = await Promise.all([getCallerFactory(), blockFliptUser(req)]);
  const domain = getRequestDomainColor(req) ?? 'blue';
  return factory({
    // 🔴 NOT a browser session. This is the FLAG-TARGETING subject, built from the
    // token: the five procedures called through this helper do not read `ctx.user`
    // (every viewer binding is `parseSubjectUserId(claims.sub)` off the verified token).
    // Middleware does see it (`applyDomainFeature`'s clamp). A block token never carries
    // moderator rights, so `ctx.user` has no moderator flag; `features` keeps it, because
    // Flipt's `moderators` segment must still match (see `blockFliptUser`). A procedure that
    // requires a real browser session must not be called through this helper (see the
    // ledger test named in the file docblock); if a procedure ever starts reading
    // `ctx.user`, that is a NEW decision to make deliberately.
    user: fliptUser && { ...fliptUser, isModerator: false },
    acceptableOrigin: true,
    features: getFeatureFlagsLazy({ req, user: fliptUser }),
    track: new Tracker(req, res),
    ip: resolveClientIpOrNull(req) ?? '',
    cache: {
      browserTTL: 3 * 60,
      edgeTTL: 3 * 60,
      staleWhileRevalidate: 60,
      canCache: true,
      skip: false,
    },
    res,
    req,
    domain,
    // Non-client-facing context — an always-open signal, matching publicApiContext2.
    signal: new AbortController().signal,
    tokenScope: TokenScope.Full,
    apiKeyId: undefined,
    apiKeyType: undefined,
    subject: undefined,
    // No `as BlocksCaller` here: with `callerFactory` typed, the literal above is
    // checked against `Context` and the return type follows. Re-adding a cast would
    // silently restore the hole this removed.
  });
}
