import { downloadNameShowsSfwFace } from '~/server/utils/browsing-level';
import { showsSfwFace } from '~/shared/utils/model-sfw-face';
import type { NextApiRequest, NextApiResponse } from 'next';
import { recordBlockClaimsRateLimitRefusal } from '~/server/services/blocks/rate-limit-refusal.service';
import { withAxiom } from '@civitai/next-axiom';
import * as z from 'zod';

import {
  withBlockScope,
  type BlockScopedNextApiRequest,
} from '~/server/middleware/block-scope.middleware';
import { handleEndpointError } from '~/server/utils/endpoint-helpers';
import { getNextPage } from '~/server/utils/pagination-helpers';
import {
  ModelSearchMeiliTimeoutError,
  resolveModelSearchIds,
  runModelSearch,
} from '~/server/services/model-search.service';
import { resolveCatalogViewerMaturity } from '~/server/utils/block-catalog-viewer-level';
import { checkBlockCatalogRateLimit } from '~/server/utils/block-catalog-rate-limit';
import { getRegion, isRegionRestricted } from '~/server/utils/region-blocking';
import {
  blockToolDeclarations,
  boundToolResult,
  getBlockTool,
  neutralizeAirLiterals,
  projectModelForTool,
  DEFAULT_TOOL_RESULT_ITEMS,
  MAX_TOOL_RESULT_ITEMS,
  TOOL_SORTED_QUERY_CANDIDATES,
} from '~/server/services/blocks/tools/registry';
import {
  MAX_TOOL_NAME_CHARS,
  TOOL_NAME_PATTERN,
} from '~/server/services/blocks/steps/chat-completion.step';
import { MetricTimeframe } from '~/shared/utils/prisma/enums';
import { constants } from '~/server/common/constants';
import { appRateLimitMeta, sendAppRateLimited } from '~/server/utils/app-rate-limit';

/**
 * App Blocks TOOL SURFACE (#398 AC5).
 *
 *   GET  /api/v1/blocks/tools   → the read-only tool definitions a block may
 *                                 declare to a chat model.
 *   POST /api/v1/blocks/tools   → body `{ name, arguments }`; executes one
 *                                 registered tool and returns a projected result.
 *
 * Auth: ANY valid block token, no required scope — identical reasoning to
 * `blocks/models.ts`, which this endpoint is a thin, model-shaped view of. The
 * data is public, maturity-clamped catalog content; the token is required for
 * its signed `maxBrowsingLevel` claim, not for authorization.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 🔴 THE CLAMP IS APPLIED HERE, IN THIS HANDLER. It is NOT inherited from the
 * `/api/v1/blocks/*` prefix.
 *
 * `withBlockScope` gives this route the JWT gate, revocation, `private,
 * no-store`, the opaque-origin CORS and the audit row. It does NOT give it the
 * maturity clamp — `blocks/models.ts` states this in its own words, that
 * `resolveCatalogViewerBrowsingLevel` "remains the whole authority surface". A route
 * added under this prefix that forgets the call is UNCLAMPED while looking
 * exactly as protected as its neighbours, and nothing in the wrapper would say
 * so. That is the single most important line in this file, and it is why the
 * suite asserts the clamped level reaches `runModelSearch` with a positive
 * control rather than merely asserting a 200.
 *
 * 🔴 WHY THIS IS NOT AN MCP PROXY. `mcp.civitai.com` exposes the same catalog
 * search, and proxying it would look like less work. Measured: its
 * `search_models` takes no maturity parameter and is `additionalProperties:
 * false`, so the viewer's ceiling cannot be passed IN; and its results carry
 * only `air`/`id`/`name`/`type`, with no maturity metadata, so the ceiling
 * cannot be applied to what comes BACK either. Combined with the clamp not
 * riding on the prefix, a proxy under this path would be an unclamped catalog
 * read. The full reasoning lives in
 * `~/server/services/blocks/tools/registry`'s header.
 * ─────────────────────────────────────────────────────────────────────────────
 */

export const config = { api: { bodyParser: { sizeLimit: '8kb' } } };

/**
 * The wire body. `arguments` is deliberately `unknown` here: the per-tool schema
 * in the registry is the real contract, and validating it twice — once loosely
 * at the wire and once strictly per tool — is how the two drift.
 */
const callSchema = z
  .object({
    // 🔴 PATTERN-BOUNDED AT THE WIRE, and not merely for tidiness. Both 400
    // bodies below REFLECT this value back to the caller, and the caller is an
    // untrusted sandboxed iframe that will hand our reply to a chat model as a
    // `role:'tool'` message. `containsAirReference` (the chat step's entitlement
    // guard) throws FORBIDDEN on the literal `urn:air:` ANYWHERE in a submitted
    // step input — so an unbounded `name` lets a caller compose a 400 body it can
    // never replay, with no diagnostic explaining why. The pattern makes the
    // reflection structurally inert instead of relying on the scrub below.
    //
    // Same pattern the chat step enforces on a declared tool name, IMPORTED
    // rather than re-spelled: `registry.ts` already documented the coupling in
    // prose, and a second copy is how the two drift.
    //
    // The LENGTH bound is imported for the same reason as the pattern beside
    // it. It used to be a literal `64` — the chat step's `MAX_TOOL_NAME_CHARS`
    // was module-private, so the two agreed only by inspection, which is the
    // drift class the `.regex` above had already closed one axis over. That
    // constant is now exported and imported here, so there is one number.
    name: z.string().min(1).max(MAX_TOOL_NAME_CHARS).regex(TOOL_NAME_PATTERN),
    arguments: z.unknown().optional(),
  })
  .strict();

/**
 * The route's default is the registry's, imported rather than re-spelled: the
 * `limit` declaration served to the model interpolates the SAME constant, so
 * the number the model is told and the number applied here cannot drift.
 */
const DEFAULT_LIMIT = DEFAULT_TOOL_RESULT_ITEMS;

const baseHandler = withAxiom(async function handler(req: NextApiRequest, res: NextApiResponse) {
  const claims = (req as BlockScopedNextApiRequest).blockClaims;
  if (!claims) {
    // 🔴 THIS IS THE GATE, NOT A BACKSTOP. `withBlockScope` does NOT reject and
    // return on its own in THREE cases — in each it FALLS THROUGH to the wrapped
    // handler with `blockClaims` unset, so deleting these lines does not lose a
    // redundant check, it serves the tool declarations unauthenticated:
    //
    //   1. no bearer token present;
    //   2. a bearer `isBlockJwt` rejects. READ THAT FUNCTION, it is wider than
    //      "not a 3-part JWS": it returns false for anything that is not three
    //      NON-EMPTY dot-separated segments, for a header that fails to
    //      base64url-decode or JSON.parse, AND for a decodable header whose
    //      `alg` is not `RS256` or whose `typ` is not `JWT`. So a well-formed
    //      JWS signed with the wrong alg falls through here too — the legacy
    //      opaque API-key path is one instance of this case, not its definition.
    //      (1) and (2) are one branch, `if (!bearer || !isBlockJwt(bearer))`,
    //      which is why they are easy to count as one;
    //   3. `app-blocks-runtime-enabled` off — including absent, and Flipt down,
    //      which the middleware resolves as false by design.
    //
    // 🔴 COUNT THEM IN THE MIDDLEWARE, NOT HERE. This comment has now been wrong
    // TWICE about this same gate: first calling it "defense in depth", then
    // naming two of the three fall-throughs. Both times the error was restating
    // a remembered shape instead of reading `withBlockScope`. If you touch this,
    // go read the branches.
    //
    // Pinned by its own test; a mutant that removes it previously survived the
    // whole suite, which is why the comment is explicit about what it holds.
    res.status(401).json({ error: 'Block token required' });
    return;
  }

  // ── GET: the declarations. Served from a static in-process registry — no
  // catalog access, no database read, no external call.
  //
  // 🔴 DELIBERATELY NOT RATE-LIMITED, and the honest reason is NOT the one this
  // comment used to give ("cheap, no catalog access"). That reasoned about
  // CATALOG cost only, and a GET is not free: like every route under this
  // prefix it still costs `withBlockScope` a Redis revocation read and a
  // `BlockScopeInvocation` insert. The reasons it is still right to leave
  // unlimited are:
  //
  //   1. that cost belongs to the PREFIX, not to this route. Every
  //      `/api/v1/blocks/*` endpoint pays it per request, so metering this one
  //      GET would not address the class — it would just be the one route that
  //      happens to have been looked at.
  //   2. the limiter available here is the wrong one. `checkBlockCatalogRateLimit`
  //      is the SHARED catalog budget, spent below by the POST. Charging a
  //      static declarations read against it would take search budget away from
  //      the block for fetching the contract it needs in order to search — a
  //      block that fetches declarations once per turn would throttle its own
  //      catalog access.
  //
  // If the audit-row volume ever needs bounding, the fix is a prefix-level
  // limit in the middleware, not a local one here.
  if (req.method === 'GET') {
    res.status(200).json({ tools: blockToolDeclarations() });
    return;
  }

  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  const parsed = callSchema.safeParse(req.body);
  if (!parsed.success) {
    // 🔴 `.message`, NOT the ZodError object. Measured: `JSON.stringify({error:
    // zodError})` emits `{"name":"ZodError","message":"[…issues…]"}`, and those
    // issues echo the caller's own keys verbatim (`"keys":["<their key>"]`). That
    // is caller input rather than server internals — no Prisma table/column, no pg
    // row value — so it is not the disclosure the ledger is named for. It is still
    // an error OBJECT on the wire, and the scrub below is what makes the echo safe
    // to replay rather than the shape being harmless.
    res.status(400).json({
      error: neutralizeAirLiterals(`invalid request body: ${parsed.error.message}`),
    });
    return;
  }

  // ── THE ALLOWLIST. An unregistered name never reaches a handler. `getBlockTool`
  // reads a null-prototype map, so a prototype key (`toString`, `constructor`)
  // returns undefined and is rejected here rather than resolving to a truthy
  // inherited value.
  const tool = getBlockTool(parsed.data.name);
  if (!tool) {
    // Not scrubbed, and it does not need to be: `name` cleared
    // `TOOL_NAME_PATTERN` above, which admits no `:` and therefore cannot carry
    // `urn:air:`. The scrub on the two bodies that CAN echo free text is what
    // does the work; adding one here would imply this reflection is unbounded.
    res.status(400).json({
      error: `unknown tool '${parsed.data.name}'`,
    });
    return;
  }

  // ── PER-TOOL ARGUMENT CONTRACT, strict. This is the SAME schema the served
  // declaration's `parameters` is derived from, so the model cannot be shown a
  // contract this route does not enforce.
  const args = tool.argsSchema.safeParse(parsed.data.arguments ?? {});
  if (!args.success) {
    // SCRUBBED: unlike `name`, an argument value is free text (`query`), and zod
    // echoes offending values and unrecognized keys into `.message`. A caller
    // that sends `query: "urn:air:…"` would otherwise get a 400 body it cannot
    // replay as a `role:'tool'` message.
    res.status(400).json({
      error: neutralizeAirLiterals(
        `invalid arguments for tool '${tool.name}': ${args.error.message}`
      ),
    });
    return;
  }

  // Per-token rate limit, keyed on the stable blockInstanceId — same limiter the
  // catalog endpoint uses, and shared with it deliberately: a block cannot get a
  // second catalog budget by calling the same search through the tool surface.
  // Runs BEFORE the expensive search.
  const rateLimit = await checkBlockCatalogRateLimit(claims.blockInstanceId);
  if (!rateLimit.allowed) {
    recordBlockClaimsRateLimitRefusal({
      claims,
      surface: 'rest',
      bucket: 'catalog',
      endpoint: 'tools_call',
      retryAfterSeconds: rateLimit.retryAfterSeconds,
    });
    sendAppRateLimited(
      res,
      appRateLimitMeta('apps.catalog', rateLimit.retryAfterSeconds),
      'Rate limit exceeded, please retry shortly.'
    );
    return;
  }

  // 🔴 AUTHORITATIVE CLAMP — see the header. Never the client's; the tool
  // argument schema does not even carry a maturity field to ignore.
  const regionRestricted = isRegionRestricted(getRegion(req));
  const { browsingLevel, isSfwCeiling } = resolveCatalogViewerMaturity(claims, {
    regionRestricted,
  });

  try {
    if (tool.name === 'search_models') {
      const { query, types, baseModels, limit, sort, period, supportsGeneration } = args.data as {
        query?: string;
        types?: string[];
        baseModels?: string[];
        limit?: number;
        sort?: string;
        period?: string;
        supportsGeneration?: boolean;
      };
      // The `Math.min` is redundant TODAY — `searchModelsArgs.limit` is already
      // `.max(MAX_TOOL_RESULT_ITEMS)`, so a larger value is rejected before it
      // reaches here. It stays deliberately: it is the last bound before a value
      // becomes a Meilisearch `limit`, and the schema that makes it redundant
      // lives in a different module. Deleting it would make this route's
      // page-size safety a property of a file it does not own, and the failure
      // if that schema ever relaxes is an unbounded catalog read. A redundant
      // clamp costs one comparison; removing a bound is the wrong direction.
      const effectiveLimit = Math.min(limit ?? DEFAULT_LIMIT, MAX_TOOL_RESULT_ITEMS);
      // `types` arrives as an array now, so there is nothing to wrap. The old
      // `type ? [type] : undefined` existed only because the schema exposed a
      // SINGULAR field over a hand-written six-value enum.

      // 🔴 A TEXT QUERY SILENTLY DISCARDED `sort` UNTIL THIS EXISTED.
      // `runModelSearch` restores Meilisearch's relevance order whenever a
      // `query` is present, which overwrites the database's `sort` ordering.
      // So "the most popular models" ranked correctly while "the most popular
      // ANIME models" — the same question, scoped — came back in relevance
      // order, with nothing to indicate the sort had been dropped. Only an
      // EXPLICIT sort opts out: without one there is no user intent to honour
      // and relevance is the better default.
      const sortedQuery = Boolean(query && sort);

      // 🔴 THE MEILI HOP IS NOW CONDITIONAL, mirroring `blocks/models.ts`.
      //
      // ⚠️ CORRECTED: an earlier version of this comment claimed an
      // unconditional hop "would hand `runModelSearch` an EMPTY `searchIds`
      // rather than the 'no text filter' it means" — i.e. that it would produce
      // a WRONG RESULT SET. That is false, and an audit caught it.
      // `runModelSearch` gates BOTH id paths on `query` (`ids: query ? searchIds
      // ?? [] : queryIds`, and the relevance restore), so with `query`
      // undefined the empty `searchIds` is never consulted and the result would
      // have been identical. What the condition actually saves is a pointless
      // Meilisearch round-trip and the 503 exposure that comes with it. Worth
      // doing, but for that reason and not the scary one.
      let searchIds: number[] = [];
      try {
        if (query) {
          const meili = await resolveModelSearchIds({
            query,
            // 🔴 WIDER WHEN A SORT MUST WIN. Meili ranks by relevance; the
            // database then orders whatever ids it is handed. Pulling only the
            // page size would sort the 5 most RELEVANT matches, not the top of
            // the matching set — see TOOL_SORTED_QUERY_CANDIDATES.
            limit: sortedQuery ? TOOL_SORTED_QUERY_CANDIDATES : effectiveLimit,
            browsingLevel,
            types,
            baseModels,
            supportsGeneration,
          });
          searchIds = meili.searchIds;
        }
      } catch (e) {
        if (e instanceof ModelSearchMeiliTimeoutError) {
          res.setHeader('Retry-After', '2');
          // 🔴 A LITERAL, NOT `e.message`, AND THAT IS THE POINT — CI caught the
          // difference. `rest-error-envelope-ledger` flags `{ error: <ident>.message }`
          // as a class, because the shape is indistinguishable from serving a
          // DRIVER-authored message (a Prisma error carries table + column; a pg
          // 23505 carries the offending ROW VALUE). Here the value happens to be
          // our own first-party string, so this was over-reporting rather than a
          // live disclosure — but the ledger's own docstring says the remedy for
          // that is a baseline entry, and a brand-new route does not belong in a
          // list of PRE-EXISTING unfixed offenders. Writing the string here costs
          // nothing, removes the offence instead of recording it, and cannot
          // drift if `ModelSearchMeiliTimeoutError`'s text changes.
          //
          // `blocks/models.ts` has the identical `e.message` line and IS
          // baselined. Do not copy it back.
          res.status(503).json({ error: 'Model search is temporarily overloaded — please retry.' });
          return;
        }
        throw e;
      }

      const baseUrlOrigin = getNextPage({ req }).baseUrl.origin;
      const { items } = await runModelSearch(
        {
          types: types as never,
          baseModels,
          supportsGeneration,
          // 🔴 THE MODEL'S CHOICE, FALLING BACK TO THE SAME DEFAULT THIS LINE
          // USED TO HARDCODE — the identical `sort ?? default` expression
          // `blocks/models.ts` uses. Hardcoding it here is what made "the most
          // popular models" unanswerable: the only lever left was `query`, so
          // the ranking word became the search term.
          sort: (sort ?? constants.modelFilterDefaults.sort) as never,
          ...(sortedQuery ? { preserveRelevanceOrder: false } : {}),
          // Same shape as `sort`, and for the same reason: a hardcoded AllTime
          // makes "most downloaded THIS MONTH" unaskable. `blocks/models.ts`
          // still hardcodes this one, so the tool is deliberately WIDER than the
          // sibling here — matching the public schema, which has always had it.
          period: (period ?? MetricTimeframe.AllTime) as never,
          limit: effectiveLimit,
          query,
          searchIds,
          // Same strictness as the catalog endpoint: blocks stay strict on both
          // the minor and the maturity axis.
          disableMinor: true,
        },
        {
          // CLAMPED — never the client's, and no passthrough that could widen it.
          browsingLevel,
          nsfwImagePassthrough: false,
          user: undefined,
          baseUrlOrigin,
          // A token held to SFW gets the .com face in file names too, whatever the host and region.
          fileShowSfwFace: showsSfwFace(browsingLevel) || downloadNameShowsSfwFace(req),
          // As on `blocks/models.ts`: Public-availability versions only. Without it a text query
          // (which hands getModelsRaw an id list, and so turns its own private-version filter
          // off) can surface a Private version as the model's latest.
          publicVersionsOnly: true,
        }
      );

      const projected = items
        .map((item) => projectModelForTool(item))
        .filter((m): m is NonNullable<typeof m> => m !== null);
      const bounded = boundToolResult(projected);

      res.status(200).json({
        tool: tool.name,
        result: bounded,
        // Advisory, exactly as the catalog endpoint echoes it — the clamp itself
        // is authoritative and already applied.
        maturity: { browsingLevel, sfwOnly: isSfwCeiling },
      });
      return;
    }

    // Unreachable while the registry has one entry, and a compile-visible place
    // to notice when a second is added without a dispatch arm.
    res.status(500).json({ error: `tool '${tool.name}' has no dispatch implementation` });
    return;
  } catch (e) {
    handleEndpointError(res, e);
    return;
  }
});

// No requiredScope — any valid block token, exactly as blocks/models.ts. The
// maturity clamp in the handler is the whole authority surface.
// allowOpaqueOrigin: an UNVERIFIED block runs at an opaque origin (`Origin:
// null`) and calls this directly from the sandboxed iframe, so it needs
// `ACAO: null` to clear the CORS preflight.
export default withBlockScope(baseHandler, {
  // 🔴 TWO LABELS, ONE PATH. The GET is a static registry read; the POST runs a
  // Meilisearch query and a catalog read, and is the only request here that can
  // be slow, rate-limited or 503. One label merged them, so the RED series
  // could not answer "are tool CALLS degrading" — and since the GET outnumbers
  // the POST, the merged p95 tracked the cheap half.
  //
  // Every value this can return is written out here; nothing is derived from
  // `req.url` or any other client-controlled input.
  endpoint: (req) => (req.method === 'POST' ? 'tools_call' : 'tools'),
  allowOpaqueOrigin: true,
  // GET is a static in-process tool registry; POST is a catalog search on the same clamped
  // path blocks/models.ts serves. No requiredScope, nothing viewer-scoped, nothing written
  // — so refusing on an unreachable replica removes no takedown path. Both methods are
  // covered by this one declaration, which is correct: neither discloses anything the
  // approval row gates.
  onApprovalLookupFailure: 'serve',
});
