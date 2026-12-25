import { initTRPC, TRPCError } from '@trpc/server';
import { getHTTPStatusCodeFromError } from '@trpc/server/http';
import type { StaffOwnerVerb } from '~/server/services/blocks/staff-act-as.service';
import { recordPrivilegedRouteRejection } from '~/server/auth/privileged-route-rejections';
import { withDomainBrowsingLevels } from '~/server/utils/browsing-level';
import {
  ACTION_UNAVAILABLE_WHILE_IMPERSONATING,
  assertNotImpersonating,
} from '~/server/auth/refuse-while-impersonating';
import { EMAIL_VERIFICATION_REQUIRED_MESSAGE } from '~/server/common/content-restriction';
import { requiresEmailVerification } from '~/server/common/email-verification-gate';
import { mutedAccountRefusal } from '~/server/services/account-restriction.service';
import { isAccountMuted } from '~/server/services/account-standing.service';
import type { NextApiRequest } from 'next';
import { OnboardingSteps } from '~/server/common/enums';
import { withSpan } from '~/server/utils/otel-helpers';
import { HEAVY_REQUEST_CONCURRENCY, withBulkheadSlotOrBusy } from '~/server/utils/request-bulkhead';
import { trpcProcedureDuration, trpcClientReadCapabilityRequests } from '~/server/prom/client';
import { isFeedGoParityReplay } from '~/server/trpc/feed-go-parity-replay';
import { recordTrpcCall } from '~/server/prom/route-traffic.metrics';
import { recordSsrPrefetchCall } from '~/server/prom/ssr-prefetch-calls.metrics';
import {
  TRPC_PROCEDURE_VIA_PLACEHOLDER,
  trpcProcedureVia,
  type TrpcProcedureVia,
} from '~/server/prom/trpc-procedure-via';
import {
  recordTrpcCaller,
  safeClassifyTrpcCaller,
  trpcRequestShape,
  TRPC_CALLER_METRICS_ENABLED,
  type TrpcCallerClass,
  type TrpcRequestShape,
} from '~/server/prom/trpc-caller.metrics';
import { canDecodeDevalueResponse, isWebClient } from '~/server/utils/client-version-saturation';
import { maybeLogTrpcSlow } from '~/server/logging/trpc-slow-log';
import { longTaskLabelsArmed, runWithLongTaskLabel } from '~/server/eventloop-longtask';
import {
  pyroscopeArmed,
  rememberResultRoute,
  serializedValueRoute,
  withProfileRoute,
} from '~/server/pyroscope-labels';
import { currentSerializeCtx, instrumentSerialize } from '~/server/logging/trpc-serialize-log';
import { buildTransformer, onDevalueWriteFallback } from '~/shared/utils/trpc-union-transformer';
import { responseWriteSerialize, responseWritesDevalue } from '~/server/trpc/response-write-format';
import { captureFeedGoShadowResponse } from '~/server/trpc/feed-go-shadow';
import { logToAxiom } from '~/server/logging/client';
import { createFallbackDedup, fallbackDedupKeys } from '~/server/logging/devalue-fallback-log';
import { clientNeedsUpdate, getClientConfigCached } from '~/server/utils/client-config';
import { logSysRedisFailOpen } from '~/server/redis/fail-open-log';
import type { FeatureAccess, FeatureAccessContext } from '~/server/services/feature-flags.service';
import { getFeatureFlags } from '~/server/services/feature-flags.service';
import { Flags } from '~/shared/utils/flags';
import {
  assertMayAuthorAppBlocks,
  assertSessionOrFullUserKey,
  credentialViews,
  runEnforceTokenScope,
} from '~/server/services/oauth/enforce-token-scope';
import { errorFormatter } from '~/server/trpc/error-formatter';
import { runCallerRateLimit } from '~/server/trpc/caller-rate-limit';
import { toDbUnavailableError } from '~/server/utils/errorHandling';
import { toSessionUnconfirmedTrpcError } from '~/server/auth/session-unconfirmed';
import type { Context } from './createContext';
import { appBlocksAuthorAccount } from '~/server/auth/full-user-credential';
import { isAppDeveloper } from '~/shared/utils/app-blocks-access';

// Attribute + ship each devalue-write fallback (a non-POJO response payload that
// fell back to superjson — see writeSerializeWithFallback). Path comes from the
// serialize ALS ctx because tRPC doesn't thread the procedure into the
// transformer (and onError never fires — the response still succeeds).
//
// The ctx path is the RAW, client-controlled, comma-joined batch string
// (`req.query.trpc`), so we normalize it to the individual offending
// procedure(s) (fallbackDedupKeys) before deduping — otherwise a client could
// re-frame one offender across many batches to defeat the window — and dedup
// through a SIZE-BOUNDED windowed map so a long-lived module can't grow it
// unboundedly. Each distinct procedure logs at most once per window; a
// multi-procedure batch (~1% of traffic) over-attributes to its co-batched
// procedures, which is an acceptable, bounded cost for the offender list.
const fallbackDedup = createFallbackDedup({ windowMs: 30_000, maxSize: 1000 });
onDevalueWriteFallback((error) => {
  const rawPath = currentSerializeCtx()?.path ?? 'unknown';
  const now = Date.now();
  const message = error instanceof Error ? error.message : String(error);
  for (const path of fallbackDedupKeys(rawPath)) {
    if (!fallbackDedup.shouldLog(path, now)) continue;
    void logToAxiom({
      name: 'devalue-write-fallback',
      type: 'warning',
      path,
      message,
    });
  }
});

/**
 * How a procedure gates scoped tokens: one required bitmask (every bit needed), or a list of
 * scopes of which any one admits. Never both: a meta that sets both is a type error here and
 * refused at call time by `runEnforceTokenScope`.
 */
type TRPCScopeMeta =
  | {
      /** Bitwise token scope required for this procedure. Checked against ctx.tokenScope. */
      requiredScope?: bigint;
      anyOfScopes?: never;
    }
  | {
      requiredScope?: never;
      /** A scoped token passes with any one of these. An empty list refuses every scoped token. */
      anyOfScopes: readonly bigint[];
    };

export type TRPCMeta = TRPCScopeMeta & {
  /**
   * When true, this procedure cannot be invoked via API key or OAuth token,
   * regardless of scope — only session auth (browser cookie) is allowed.
   * Used for Civitai-side buzz-spending operations (tips, bounty creation,
   * cosmetic purchases, etc.). Buzz spend through tokens is delegated entirely
   * to the orchestrator.
   */
  blockApiKeys?: boolean;
  /**
   * When true, a token-based request must be a full-scope personal API key
   * (`isFullScopeUserKey`); session auth is unaffected.
   */
  requireFullUserCredential?: boolean;
};

const t = initTRPC
  .context<Context>()
  .meta<TRPCMeta>()
  .create({
    // superjson → devalue transformer migration: the HTTP response WRITE format
    // is chosen PER REQUEST (`responseWriteSerialize`, see
    // `src/server/trpc/response-write-format.ts`): devalue only when the pool's
    // `TRPC_WRITE_DEVALUE` master switch is on AND the request comes from a web
    // bundle that can decode it AND the response is not edge-cacheable;
    // superjson otherwise. READ stays the format-sniffing UNION. With the switch
    // off the wire is byte-for-byte superjson. The shared `buildTransformer`
    // fills the request-read / response-read (union) and request-write
    // (superjson, never exercised server-side) slots.
    transformer: buildTransformer((data: any) => {
      // instrumentSerialize times the serialize (the exact frame that pegs the
      // loop on an oversized response — see trpc-serialize-log.ts) and, only
      // above a cheap duration floor, logs the offending procedure + byte size.
      // The span label is read from the same per-request decision the write
      // uses, so the freeze-instrumentation frame name matches what is ACTUALLY
      // written (superjson vs devalue). The wrappers are pass-through.
      const devalue = responseWritesDevalue();
      const serialize = () =>
        instrumentSerialize(() =>
          withSpan(`trpc:serialize:${devalue ? 'devalue' : 'superjson'}`, () =>
            responseWriteSerialize(data)
          )
        );
      // Pyroscope: a batch serializes its results outside every procedure's label, so the
      // serialize is labelled with the procedure that produced the value (pyroscope-labels.ts).
      const profileRoute = pyroscopeArmed ? serializedValueRoute(data) : undefined;
      const written = profileRoute ? withProfileRoute(profileRoute, serialize) : serialize();
      // feed-go shadow: keeps a reference to what was written for a sampled request (one integer
      // compare when no sample is in flight). See src/server/trpc/feed-go-shadow.ts.
      captureFeedGoShadowResponse(data, written, devalue);
      return written;
    }),
    errorFormatter,
  });

export const { router, middleware, createCallerFactory } = t;

/**
 * Put it ahead of a rate limit so a refusal is not counted. With `staffOwnerVerb`, an audited staff
 * act-as owner action passes.
 */
export const rejectImpersonation = (message: string, staffOwnerVerb?: StaffOwnerVerb) =>
  t.middleware(async ({ ctx, next, getRawInput }) => {
    if (staffOwnerVerb !== undefined && ctx.impersonatedBy != null && ctx.user) {
      const { admitStaffOwnerAction } = await import(
        '~/server/services/blocks/staff-act-as.service'
      );
      await admitStaffOwnerAction(
        { ...ctx, user: ctx.user },
        staffOwnerVerb,
        await getRawInput(),
        message
      );
      return next();
    }
    assertNotImpersonating(ctx, message);
    return next();
  });

/**
 * For a procedure that spends, moves, pays out or charges the user's money: an impersonated session
 * is refused. Put it straight after the base procedure, and list the procedure in
 * money-procedures-impersonation.ratchet.test.ts.
 */
export const refuseImpersonatedMoney = rejectImpersonation(ACTION_UNAVAILABLE_WHILE_IMPERSONATING);

/**
 * Unprotected procedure
 **/
const isAcceptableOrigin = t.middleware(({ ctx: { user, acceptableOrigin }, next }) => {
  if (!acceptableOrigin)
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'Please use the public API instead: https://developer.civitai.com/',
    });
  return next({ ctx: { user, acceptableOrigin } });
});

async function needsUpdate(req?: NextApiRequest) {
  if (!isWebClient(req?.headers)) return false;
  // Fail open: if sysRedis is unreachable, don't force a client update —
  // every tRPC call runs through enforceClientVersion, so a throw here
  // would 500 every authenticated request during a sysRedis incident.
  let client: Record<string, string>;
  try {
    client = await getClientConfigCached();
  } catch (err) {
    logSysRedisFailOpen('read-degraded', 'needsUpdate', err);
    return false;
  }
  return clientNeedsUpdate(req?.headers, client);
}

const enforceClientVersion = t.middleware(async ({ next, ctx }) => {
  // Serializer-migration saturation instrument: for WEB clients only, bucket this
  // procedure by whether the reported bundle can decode the union serializer
  // (Phase-1-capable). Bounded label (true/false), memoized semver compare — a
  // Map lookup on the hot path after warmup. Non-web (API-key / server-to-server)
  // requests have no browser bundle and are excluded so the ratio stays purely
  // about the SPA population the Phase-2 write-flip gate cares about. Counted
  // before next() so it reflects attempts even if the resolver throws.
  if (isWebClient(ctx.req?.headers)) {
    trpcClientReadCapabilityRequests.inc({
      phase1_capable: canDecodeDevalueResponse(ctx.req?.headers) ? 'true' : 'false',
    });
  }
  // if (await needsUpdate(ctx.req)) {
  //   throw new TRPCError({
  //     code: 'PRECONDITION_FAILED',
  //     message: 'Update required',
  //     cause: 'Please refresh your browser to get the latest version of the app',
  //   });
  // }
  const result = await next();
  // The header itself is set in the route's responseMeta: on a streamed batch the response head
  // is already written by now, and setting it here throws.
  if (await needsUpdate(ctx.req)) ctx.cache.edgeTTL = 0;
  return result;
});

const applyDomainFeature = t.middleware(async (options) => {
  const { next, ctx } = options;
  // v11: `rawInput` became the async `getRawInput()`. The capped levels go to the rest of the chain
  // on a copy: the caller's object can be a server-side helper's query key (see
  // `withDomainBrowsingLevels`).
  const raw = await options.getRawInput();
  const input = withDomainBrowsingLevels(raw, ctx);
  return input === raw ? next() : next({ getRawInput: async () => input });
});

/**
 * Token scope enforcement middleware (fail-safe).
 * - Session auth (no apiKeyId) always passes.
 * - Procedures without `.meta({ requiredScope })` implicitly require `TokenScope.Full`.
 *   Scoped tokens are denied on un-annotated endpoints; session and full-access keys
 *   pass through (subject to the blockApiKeys gate below).
 * - blockApiKeys: when set, the procedure is forbidden for any API-key/OAuth-token
 *   request regardless of scope (session auth only).
 * - requireFullUserCredential: when set, a token-based request must be a full-scope
 *   personal API key; OAuth tokens and other key types are forbidden.
 */
// `enforceTokenScope`'s body lives in a light standalone module so the OAuth
// scope-verification + unified scope-usage audit wiring is unit-testable without
// booting this heavy module. tRPC just wraps it.
const enforceTokenScope = t.middleware(({ ctx, meta, path, next }) =>
  runEnforceTokenScope({ ctx, meta, path, next })
);

// Time every procedure by path (full chain + resolver) so heavy-pool isolation
// candidates can be ranked by P99 x rate — the criterion behind the image-feed
// cutover. Placed first in the chain so it spans all downstream middleware + the
// resolver. All exported procedures derive from publicProcedure, so this covers
// every tRPC call. `path` is the fixed dotted procedure name.
//
// OPT-IN via TRPC_PROCEDURE_METRICS=true. This is a HIGH-cardinality metric:
// ~870 procedures x (buckets + sum + count) PER POD. Enabling it everywhere
// (api-primary 90-100 + heavy + SSR via createCaller + jobs ≈ 200 pods) would
// add hundreds of thousands of Prometheus active series. Enable it only on the
// pools whose isolation we're deciding (api-primary, api-heavy) and leave it off
// on SSR/jobs/canary to bound the series count and keep an instant off-switch.
const TRPC_PROCEDURE_METRICS = process.env.TRPC_PROCEDURE_METRICS === 'true';

// The actual procedure-timing logic. Generic over `next`'s return type so it
// stays transparent to tRPC's MiddlewareResult typing. Kept standalone so the
// ALS label wrapper can be applied ONLY when the long-task labels tier is armed.
//
// Always times the procedure (one `performance.now()` delta) so the always-on,
// threshold-gated slow-procedure log (`maybeLogTrpcSlow`) can NAME the offender on
// the next latency-tail spike — the gap that the OPT-IN `trpcProcedureDuration`
// metric leaves open by default. The metric histogram stays opt-in
// (`TRPC_PROCEDURE_METRICS`, high-cardinality); the slow log is free below
// threshold (a numeric compare) and emits at most one log line per slow procedure.
// A `.then()` on the existing promise (not an async IIFE) keeps the added overhead
// to a single callback + timestamp per procedure.
function runRecordProcedureDuration<T>(
  path: string,
  type: string,
  userId: number | undefined,
  caller: TrpcCallerClass | undefined,
  /** The request-shape labels for `caller` (set only for the feed procedures). */
  shape: Readonly<TrpcRequestShape> | undefined,
  next: () => Promise<T>,
  /** False for a feed-go parity replay: the procedure metrics count real callers only. */
  metrics = true,
  /** The histogram's `via` label (trpc-procedure-via.ts): `-` on every path but image.getInfinite. */
  via: TrpcProcedureVia | typeof TRPC_PROCEDURE_VIA_PLACEHOLDER = TRPC_PROCEDURE_VIA_PLACEHOLDER
): Promise<T> {
  const startedAt = performance.now();
  return next().then(
    (result) => {
      // tRPC MiddlewareResult: { ok: true; ... } | { ok: false; error: TRPCError }.
      // Read defensively so T stays transparent and a shape change can't throw.
      const r = result as unknown as { ok?: boolean; error?: { code?: string } };
      const ok = r?.ok !== false;
      const errorCode = r?.ok === false ? r.error?.code : undefined;
      const durationMs = performance.now() - startedAt;
      // Reuse the single performance.now() delta for BOTH the opt-in histogram and
      // the always-on slow-log — avoids startTimer's separate hrtime capture +
      // Object.assign per procedure. Same histogram semantics (wall-clock seconds).
      if (metrics && TRPC_PROCEDURE_METRICS)
        trpcProcedureDuration.observe({ path, via }, durationMs / 1000);
      if (metrics && caller) recordTrpcCaller(path, caller, durationMs / 1000, shape);
      maybeLogTrpcSlow({ path, type, durationMs, ok, errorCode, userId });
      return result;
    },
    (err) => {
      const durationMs = performance.now() - startedAt;
      if (metrics && TRPC_PROCEDURE_METRICS)
        trpcProcedureDuration.observe({ path, via }, durationMs / 1000);
      if (metrics && caller) recordTrpcCaller(path, caller, durationMs / 1000, shape);
      maybeLogTrpcSlow({
        path,
        type,
        durationMs,
        ok: false,
        errorCode: err instanceof TRPCError ? err.code : undefined,
        userId,
      });
      throw err;
    }
  );
}

const recordProcedureDuration = t.middleware(({ path, type, ctx, next }) => {
  const userId = ctx.user?.id;
  // feed-go's serve-side parity replay (feed-go-parity-replay.ts) re-asks for an answer feed-go
  // already served: counted, it would read as Node traffic in the per-procedure call rates and
  // latencies (up to a large share of a procedure Node no longer serves). The slow log still names it.
  const metrics = !isFeedGoParityReplay(ctx.req?.headers);
  if (metrics) recordTrpcCall(ctx.req?.headers, !!ctx.user);
  // A server-side helper's call (a page's getServerSideProps prefetch): `cache: null` is the same
  // signal the caller classifier reads as `internal`.
  if (metrics && ctx.cache === null) recordSsrPrefetchCall(path, ctx);
  const caller =
    metrics && TRPC_CALLER_METRICS_ENABLED
      ? safeClassifyTrpcCaller({
          cache: ctx.cache,
          apiKeyId: ctx.apiKeyId,
          subject: ctx.subject,
          user: ctx.user,
          bannedUser: ctx.bannedUser,
          userAgent: ctx.req?.headers?.['user-agent'],
        })
      : undefined;
  const shape = caller ? trpcRequestShape(path, caller, ctx.req) : undefined;
  // How an image.getInfinite call reached the app; the constant `-` on every other path.
  const via =
    metrics && TRPC_PROCEDURE_METRICS
      ? trpcProcedureVia(path, { cache: ctx.cache, req: ctx.req })
      : TRPC_PROCEDURE_VIA_PLACEHOLDER;
  // When the long-task LABELS tier is armed, wrap the procedure in an ALS store
  // tagged with its path so a detected synchronous block can be attributed to the
  // running procedure. This costs one AsyncLocalStorage.run() per request — the
  // async_hooks context-propagation cost — so it is OFF by default. When it is not
  // armed (the disarmed default), the procedure-timing path is a single `.then()`
  // on the existing promise. Independent of TRPC_PROCEDURE_METRICS.
  // Re-label per procedure: the request-level label in [trpc].ts is trpc:batch for batched calls.
  // The result is remembered under the same route so its serialize, which a batch runs later in
  // its response stream, carries it too (the transformer above).
  if (longTaskLabelsArmed || pyroscopeArmed) {
    const run = () =>
      runRecordProcedureDuration(path, type, userId, caller, shape, next, metrics, via);
    const route = `trpc:${path}`;
    const profiled = pyroscopeArmed
      ? () =>
          withProfileRoute(route, run).then((result) => {
            rememberResultRoute(result, route);
            return result;
          })
      : run;
    return longTaskLabelsArmed ? runWithLongTaskLabel(`trpc:${path}`, profiled) : profiled();
  }
  return runRecordProcedureDuration(path, type, userId, caller, shape, next, metrics, via);
});

// An unreachable database (or no pooled connection in time) answers a retryable 503 with a generic
// message instead of a 500 carrying the driver's text. Database-originated errors only (db-errors.ts),
// and each re-map logs a warning line, since a 503 skips the central error log. Inside
// recordProcedureDuration, so the duration metric records the code the client actually gets.
const mapDbUnavailable = t.middleware(async ({ path, next }) => {
  const result = await next();
  if (!result.ok) {
    const mapped = toDbUnavailableError(result.error, path);
    if (mapped) throw mapped;
  }
  return result;
});

// A gate that could not confirm its user answers a retryable 503. Here and not in the gate, whose other callers
// read a TRPCError as a refusal.
const mapSessionUnconfirmed = t.middleware(async ({ next }) => {
  const result = await next();
  if (!result.ok) {
    const mapped = toSessionUnconfirmedTrpcError(result.error);
    if (mapped) throw mapped;
  }
  return result;
});

// The per-key / per-session / per-account request ceiling (caller-rate-limit.ts). Last, so a call
// refused by origin or token scope is not counted, and inside recordProcedureDuration, so a refusal
// is timed and counted as the 429 the client gets. Once per call, so each call in a batch counts.
const callerRateLimit = t.middleware(({ ctx, path, next }) =>
  runCallerRateLimit({ ctx, path, next })
);

export const publicProcedure = t.procedure
  .use(recordProcedureDuration)
  .use(mapDbUnavailable)
  .use(mapSessionUnconfirmed)
  .use(isAcceptableOrigin)
  .use(enforceClientVersion)
  .use(applyDomainFeature)
  .use(enforceTokenScope)
  .use(callerRateLimit);

// Per-pod concurrency cap for CPU-heavy procedures (see request-bulkhead.ts).
// Fast-fails with 429 when a pod already has HEAVY_REQUEST_CONCURRENCY heavy
// requests in flight, so a backlog can't pin the single JS thread → probe
// timeout → Error/137. Keyed so the tRPC feed procedures and the REST
// /api/v1/images handler share one per-pod budget (they hit the same heavy path).
const withBulkhead = (key: string) =>
  t.middleware(({ next }) => withBulkheadSlotOrBusy(key, HEAVY_REQUEST_CONCURRENCY, next));

/**
 * Public procedure for CPU-heavy endpoints (e.g. the image feed). Adds a per-pod
 * concurrency cap that fast-fails (429) under overload so a request backlog can't
 * pin the single JS thread and take the pod down.
 */
export const heavyProcedure = publicProcedure.use(withBulkhead('heavy-image'));

/**
 * Reusable middleware to ensure
 * users are logged in
 */
// Shared by `isAuthed` and `isAuthedAllowRestricted`, so a check added to what "signed in" means
// reaches both.
function requireSignedIn<U extends { deletedAt?: Date | null }>(user: U | null | undefined): U {
  if (!user || user.deletedAt) throw new TRPCError({ code: 'UNAUTHORIZED' });
  return user;
}

// A banned viewer is on `bannedUser`, not `user` (see `trpcViewer`), so these two read both.
const isAuthed = t.middleware(({ ctx: { user: maybeUser, acceptableOrigin, ...ctx }, next }) => {
  const user = requireSignedIn(maybeUser ?? ctx.bannedUser);
  if (user.bannedAt)
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'You cannot perform this action because your account has been banned',
    });
  return next({
    ctx: { ...ctx, user, acceptableOrigin },
  });
});

const isMuted = middleware(async ({ ctx, next }) => {
  const { user } = ctx;
  if (!user) throw new TRPCError({ code: 'UNAUTHORIZED' });
  // The stored standing, not just the session's copy of it.
  if (user.muted || (await isAccountMuted(user.id, !!user.muted))) {
    throw await mutedAccountRefusal(user.id, user);
  }

  return next({
    ctx: { ...ctx, user },
  });
});

const isEmailVerified = middleware(({ ctx, next }) => {
  const { user } = ctx;
  if (!user) throw new TRPCError({ code: 'UNAUTHORIZED' });
  if (requiresEmailVerification(user))
    throw new TRPCError({
      code: 'FORBIDDEN',
      // No `cause` flag: `errorFormatter` forwards only `softBlock` and `tosReacceptRequired` onto
      // `shape.data`, so anything else set here reaches no client. The banner is the way out, and it
      // reads the session rather than the error.
      message: EMAIL_VERIFICATION_REQUIRED_MESSAGE,
    });

  return next({
    ctx: { ...ctx, user },
  });
});

// An impersonated session acts as the user, never as a moderator: `user` is the impersonated
// account, so a moderator impersonating another moderator would otherwise act in their name.
const isMod = t.middleware(({ ctx: { user, acceptableOrigin, ...ctx }, next }) => {
  let moderator: NonNullable<typeof user>;
  try {
    if (!user) throw new TRPCError({ code: 'UNAUTHORIZED' });
    assertNotImpersonating(ctx, ACTION_UNAVAILABLE_WHILE_IMPERSONATING);
    if (!user.isModerator)
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'You do not have permission to perform this action',
      });
    assertSessionOrFullUserKey(ctx);
    moderator = user;
  } catch (e) {
    if (e instanceof TRPCError)
      recordPrivilegedRouteRejection(ctx.req, getHTTPStatusCodeFromError(e));
    throw e;
  }
  return next({
    ctx: { ...ctx, user: moderator, acceptableOrigin },
  });
});

// The one flag a guard names. Behind `trpcFlagGuardPerRequest` it is read from `ctx.features`, the
// per-request lazy object `createContext` builds (`getFeatureFlagsLazy`): it evaluates only the key
// read, once per request, through the same per-key evaluator as `getFeatureFlags`. Off, it is read
// out of the whole registry, as before. Same answer per key either way. `?.`: a context built
// without `features` takes the old path.
export function guardFlagEnabled(
  ctx: FeatureAccessContext & { features?: FeatureAccess },
  flag: keyof FeatureAccess
): boolean {
  if (ctx.features?.trpcFlagGuardPerRequest) return !!ctx.features[flag];
  return !!getFeatureFlags(ctx)[flag];
}

/** Refuses unless the caller has at least one of `flags`. */
export const isFlagProtected = (...flags: (keyof FeatureAccess)[]) =>
  middleware(({ ctx, next }) => {
    if (!flags.some((flag) => guardFlagEnabled(ctx, flag)))
      throw new TRPCError({ code: 'FORBIDDEN' });

    return next();
  });

/** Refuses unless this credential carries moderator rights (`credentialViews(ctx).asModerator`). */
export const isModeratorView = middleware(({ ctx, next }) => {
  if (!credentialViews(ctx).asModerator) throw new TRPCError({ code: 'FORBIDDEN' });
  return next();
});

const isOnboarded = t.middleware(({ ctx, next }) => {
  const { user } = ctx;
  if (!user) throw new TRPCError({ code: 'UNAUTHORIZED' });
  if (!Flags.hasFlag(user.onboarding, OnboardingSteps.Buzz)) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'You must complete the onboarding process before performing this action',
    });
  }
  return next({
    ctx: { ...ctx, user },
  });
});

/**
 * Protected procedure
 **/
export const protectedProcedure = publicProcedure.use(isAuthed);

/**
 * Moderator procedure. A token-based request must be a full-scope personal API key, whatever
 * `requiredScope` the procedure declares.
 **/
export const moderatorProcedure = protectedProcedure.use(isMod);

/**
 * App developer procedure — authenticated + the `appBlocksAuthor` capability
 * (Flipt `app-blocks-author`, static fallback mod-only). Gates the App Blocks
 * AUTHOR surfaces (own submissions / revenue / analytics, withdraw, dev:live)
 * for a curated non-mod cohort WITHOUT granting the mod REVIEW/curation powers
 * (those stay on `moderatorProcedure`).
 *
 * Fail-CLOSED: the flag evaluator resolves `appBlocksAuthor` from Flipt when the
 * flag exists, else falls back to the static `availability: ['mod']` — so an
 * absent flag / Flipt-down yields mods only, never open-to-all.
 *
 * Moderators are a floor, read off the ACCOUNT (`appBlocksAuthorAccount`), as the REST author
 * routes and the author pages read it (`isAppDeveloper`). A moderator on a scoped key or an app
 * token has no moderator rights here (`ctx.user.isModerator` is false), and keeps this capability:
 * the flag alone would be evaluated without the moderators segment and refuse them.
 */
const hasAppBlocksAuthor = t.middleware(({ ctx, next }) => {
  assertMayAuthorAppBlocks(ctx);
  const appBlocksAuthor = guardFlagEnabled(ctx, 'appBlocksAuthor');
  if (!isAppDeveloper(appBlocksAuthorAccount(ctx), { appBlocksAuthor }))
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'You do not have access to Apps authoring',
    });
  return next();
});
export const appDeveloperProcedure = protectedProcedure.use(hasAppBlocksAuthor);

// Hubs are dark until the `user-hubs` Flipt flag exists. Fail-CLOSED: `userHubs`
// carries no static availability, so an absent flag / Flipt-down leaves every hub
// procedure refusing, which is the pre-hubs behaviour.
export const userHubProcedure = protectedProcedure.use(isFlagProtected('userHubs'));
// Reading one hub, which a public hub allows to anyone holding the link — signed
// out included. Every other hub verb stays on `userHubProcedure`.
export const publicUserHubProcedure = publicProcedure.use(isFlagProtected('userHubs'));

/**
 * Verified procedure to prevent users from making actions
 * if they haven't completed the onboarding process
 */
export const verifiedProcedure = protectedProcedure.use(isOnboarded);

/**
 * Guarded procedure to prevent users from making actions
 * based on muted/banned properties
 */
export const guardedProcedure = verifiedProcedure.use(isMuted).use(isEmailVerified);

/**
 * `guardedProcedure` minus the email-verification requirement.
 *
 * The gate lives on `guardedProcedure` so every content mutation inherits it without a call site being
 * edited, which means anything overlooked fails CLOSED. This is the deliberate way out, for the handful
 * of procedures that would otherwise 403 something the refusal is not meant to reach: reporting abuse,
 * appealing your own restriction, a browsing preference, and three queries a page needs to render.
 *
 * Reach for it only when a blocked procedure would break the user's ability to browse, to be judged, or
 * to complain — not merely because blocking it seems harsh.
 */
export const guardedProcedureAllowUnverifiedEmail = verifiedProcedure.use(isMuted);

const isAuthedAllowRestricted = t.middleware(({ ctx: { user, acceptableOrigin, ...ctx }, next }) =>
  next({ ctx: { ...ctx, user: requireSignedIn(user ?? ctx.bannedUser), acceptableOrigin } })
);

/**
 * Signed in, and nothing else: a banned or muted account passes, and so does one that never
 * finished onboarding. Those are exactly the accounts the site appeal form exists for, and every
 * other procedure refuses them.
 *
 * 🔴 For the site appeal form's two procedures only (`report.submitSiteAppeal`,
 * `report.getSiteAppealState`). A guard test fails if anything else is built on it.
 */
export const restrictedAccountAppealProcedure = publicProcedure
  .use(isAuthedAllowRestricted)
  .use(isFlagProtected('siteAppealForm'));
