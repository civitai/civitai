import { withoutCallbacks } from '~/server/services/orchestrator/workflow-redaction';
import type {
  GetWorkflowData,
  Options,
  SubmitWorkflowData,
  UpdateWorkflowRequest,
  Workflow,
  WorkflowTemplateWritable,
} from '@civitai/orchestration-client';
import {
  addWorkflowTag,
  deleteWorkflow as clientDeleteWorkflow,
  getWorkflow as clientGetWorkflow,
  patchWorkflow,
  queryWorkflows as clientQueryWorkflows,
  removeWorkflowTag,
  submitWorkflow as clientSubmitWorkflow,
  updateWorkflow as clientUpdateWorkflow,
  handleError,
  refreshBlob,
} from '@civitai/orchestration-client';
import { TRPCError } from '@trpc/server';
import type * as z from 'zod';
import { isDev, isProd } from '~/env/other';
import { logToAxiom, safeError } from '~/server/logging/client';
import type {
  PatchWorkflowParams,
  TagsPatchSchema,
  workflowIdSchema,
  workflowQuerySchema,
} from '~/server/schema/orchestrator/workflows.schema';
import type { OrchestratorCredential } from '~/server/services/orchestrator/client';
import {
  createOrchestratorClient,
  orchestratorClientFor,
} from '~/server/services/orchestrator/client';
import { throwIfApiKeyBuzzLimitRefusal } from '~/server/orchestrator/api-key-buzz-limit-refusal';
import { observeOrchestratorRead } from '~/server/services/orchestrator/orchestrator-read-metrics';
import {
  clampSubmitSource,
  classifySubmitRetryOutcome,
  observeOrchestratorSubmit,
  observeOrchestratorSubmitRetry,
} from '~/server/services/orchestrator/orchestrator-submit-metrics';
import type { OrchestratorSubmitSource } from '~/server/services/orchestrator/orchestrator-submit-metrics';
import {
  setActiveSpanAttributes,
  traceContextHeaders,
  withSpan,
} from '~/server/utils/otel-helpers';
import { refreshableBlobId } from '~/shared/orchestrator/blob-url';
import { getRetryAfterSeconds } from '~/server/services/orchestrator/retry-after';
import { rateLimitMetaFor, throwRateLimited } from '~/server/utils/rate-limit-error';
import {
  annotateOrchestratorMissingBlob,
  annotateOrchestratorSubmitFailure,
} from '~/server/services/orchestrator/submit-failure';
import {
  isUpstreamNetworkError,
  isUpstreamServerOrNetworkError,
  throwAuthorizationError,
  throwBadRequestError,
  throwInsufficientFundsError,
  throwInternalServerError,
  throwNotFoundError,
  throwRateLimitError,
  throwServiceUnavailableError,
} from '~/server/utils/errorHandling';

// Stable, user-facing copy for a transient orchestrator outage (HTTP 503). Shared
// by every read path that funnels through this module (getWorkflow → statusUpdate;
// queryWorkflows → queryGeneratedImages) so a brief upstream blip becomes one
// retry-able message instead of a wave of raw 500s with an empty body.
const ORCHESTRATOR_UNAVAILABLE_MESSAGE =
  'Generation services are temporarily unavailable. Please try again.';

// Backstop deadline for the orchestrator workflow READ (queryWorkflows). A read is
// safe to bound — the polling client simply re-fetches — so this caps a runaway
// query that would otherwise hang unbounded and pin a request. Sized well above the
// observed latency tail (max ~17.7s on the queryGeneratedImages feed) so it 503s
// essentially nothing today and only fires on a true runaway. A fired
// AbortSignal.timeout() throws a `TimeoutError`, which the existing
// `isUpstreamNetworkError` catch below classifies → retry-able 503 (no new handling
// needed). Bounds ALL queryWorkflows callers (queryGeneratedImages feed,
// queryWorkflowsByTags, queue-status, admin) — every one a request-scoped read.
const ORCHESTRATOR_QUERY_TIMEOUT_MS = 20_000;

// Backstop deadline for the single-workflow orchestrator READ (getWorkflow). This is
// the `orchestrator.statusUpdate` poll path (getWorkflowStatusUpdate → getWorkflow),
// which the generation UI fires continuously while a workflow runs — so it is the most
// re-fetchable read we have: a bounded poll simply re-polls on the next tick with no
// lost state. Left unbounded, a single getWorkflow can park on an orchestrator hang and
// pin an api-pool connection; because the pool is shared, enough parked polls
// head-of-line-block every cheap endpoint (a 7ms buzz.getBuzzAccount was seen at 40s edge
// during parks). Bounding it caps that park blast radius. Sized to match the sibling
// query backstop (well above the healthy sub-second GET tail; the ~24s GET/status p99 is
// the park itself), so it 503s essentially nothing today and fires only on the park tail;
// tighten later once the healthy-tail p99 is confirmed via the latency dashboard. A fired
// AbortSignal.timeout() surfaces a `TimeoutError`, which the existing getWorkflow catch /
// default branch classifies via isUpstreamNetworkError → retry-able 503 (no new handling).
export const ORCHESTRATOR_GET_TIMEOUT_MS = 20_000;

// Per-attempt backstop for the whatIf cost-estimate SUBMIT only (not generate). whatIf
// (orchestrator.whatIfFromGraph) is a side-effect-free estimate that, on img2img inputs,
// can hang ~30s on an orchestrator source-image-download step; with the default 3
// retries that amplifies to ~90s AND head-of-line-blocks the entire api pool at the
// connection layer (a 7ms buzz.getBuzzAccount handler was observed taking 40s at the
// edge during these parks). 8s is chosen safely above the observed orchestrator submit
// P99 (~4.7s) so it fires only on the genuine source-hang tail, not on legit slow-but-OK
// submits. We KEEP the 3-attempt retry (transient blips still recover — koenbeuk's
// concern from the closed #2776/#2807) but bound EACH attempt: a fresh
// AbortSignal.timeout per iteration aborts only the stuck attempt and the loop retries.
// With 3 attempts + backoff (~0.5s + 1.5s) the whatIf worst case becomes ~26s instead
// of ~90s; tighten later if the p99 headroom allows. A fired timeout throws a
// TimeoutError, which the existing catch treats as a transient failure → backoff + retry,
// and the final exhaustion is classified as a retry-able 503 (see submitWorkflow). The
// orchestrator-side root fix (stamp source dims / bound the download) is orch #261.
const WHATIF_SUBMIT_ATTEMPT_TIMEOUT_MS = 8_000;

// Bounds for a REAL (non-whatIf) submit. Unbounded, an orchestrator that accepts the connection
// and never answers parks the request for as long as the socket lives, and the retry loop does it
// up to three times. The generate submit's p99 was measured at ~1.5s over one day and ~13.7s over
// seven, so 30s per attempt sits above the tail; the trade-off is that the rare slower-than-30s
// success now ends as a 503 instead. The 60s deadline caps the whole call, retries and backoff
// included. A timed-out attempt may still have been accepted and charged, and may still be in
// flight, so it is never retried (a 5xx or a network error still is); a generate submit's error
// tells the user to check their queue before retrying. A caller that asks the orchestrator to hold
// the request open (`query.wait`, in seconds) gets at least that wait plus SUBMIT_WAIT_MARGIN_MS
// for the attempt and the deadline, and no retry is started with less than that left. The floor is
// capped at SUBMIT_WAIT_FLOOR_MAX_MS, under the HTTP client's ~300s headers timeout, so a very long
// wait ends as our own (unretried) timeout rather than a retried network error.
// `ORCHESTRATOR_SUBMIT_BOUNDS=off` is the off-switch (read per call).
const SUBMIT_ATTEMPT_TIMEOUT_MS = 30_000;
const SUBMIT_DEADLINE_MS = 60_000;
const SUBMIT_WAIT_MARGIN_MS = 15_000;
const SUBMIT_WAIT_FLOOR_MAX_MS = 280_000;

/** The budget an attempt needs to cover the caller's `query.wait` (seconds), or undefined. */
function waitFloorMs(query: unknown) {
  const wait = (query as { wait?: unknown } | undefined)?.wait;
  if (typeof wait !== 'number' || !(wait > 0)) return undefined;
  return Math.min(wait * 1000 + SUBMIT_WAIT_MARGIN_MS, SUBMIT_WAIT_FLOOR_MAX_MS);
}

/** Never cut off a wait the caller asked the orchestrator for: raise both bounds to cover it. */
function boundsCoveringWait(
  bounds: { perAttemptTimeoutMs?: number; deadlineMs?: number },
  query: unknown
) {
  const floorMs = waitFloorMs(query);
  if (floorMs == null) return bounds;
  return {
    ...(bounds.perAttemptTimeoutMs == null
      ? {}
      : { perAttemptTimeoutMs: Math.max(bounds.perAttemptTimeoutMs, floorMs) }),
    ...(bounds.deadlineMs == null ? {} : { deadlineMs: Math.max(bounds.deadlineMs, floorMs) }),
  };
}

// The generate submit's 503: it may have been accepted before the failure, so a blind re-click
// could be a second charge. Keeps the "temporarily unavailable" wording of the generic message.
const SUBMIT_MAY_BE_QUEUED_MESSAGE =
  'Generation services are temporarily unavailable. Your request may already be queued — check your queue before retrying.';

function submitBoundsDisabled() {
  return process.env.ORCHESTRATOR_SUBMIT_BOUNDS === 'off';
}

// Classify an orchestrator CLIENT failure as a fired abort deadline vs any other error — for the additive
// metrics ONLY (does NOT touch control flow / error mapping). Originally the read-backstop classifier
// (#2883, ORCHESTRATOR_GET_TIMEOUT_MS / ORCHESTRATOR_QUERY_TIMEOUT_MS); it now has FOUR call sites, two of
// them on the SUBMIT path where it decides the `outcome` label and whether
// `orchestrator_submit_timeouts_total` increments — so it is load-bearing for more than the read metric,
// despite the name. A fired `AbortSignal.timeout()` surfaces as an Error/DOMException named `TimeoutError`
// (or `AbortError` for a composed/manual abort), which is why a CALLER-supplied `options.signal` also lands
// here. Because `createOrchestratorClient` does NOT set `throwOnError`, this shape appears on BOTH the
// `.catch` reject path (a mid-body abort rejects) AND the `if (!data)` resolve path (a pre-response abort
// RESOLVES with `{ error: TimeoutError, response: undefined }`) — so every call site classifies with this.
// Walks the `.cause` chain briefly since tRPC/undici nest the original.
function isOrchestratorReadTimeout(e: unknown): boolean {
  let cur = e as { name?: string; cause?: unknown } | undefined;
  for (let depth = 0; depth < 4 && cur && typeof cur === 'object'; depth++) {
    if (cur.name === 'TimeoutError' || cur.name === 'AbortError') return true;
    cur = cur.cause as typeof cur;
  }
  return false;
}

export async function queryWorkflows({
  token,
  fromDate,
  toDate,
  ...query
}: z.output<typeof workflowQuerySchema> & {
  token: string;
  hideMatureContent: boolean;
  /** Workflows carrying any of these tags are left out. Server-set only, never client input. */
  excludeTags?: string[];
}) {
  const client = createOrchestratorClient(token);

  // Additive read instrumentation: time ONLY the orchestrator client network call (not the whole handler) and
  // record exactly one observation — in the `.catch` on a reject, else on the resolve path below. See
  // orchestrator-read-metrics.ts for why. Purely observational; does NOT change any control flow / mapping.
  const readStart = performance.now();
  const { data, error } = await clientQueryWorkflows({
    client,
    // Read backstop: abort a runaway orchestrator query (see constant above). The
    // resulting TimeoutError is caught below and mapped to a retry-able 503.
    signal: AbortSignal.timeout(ORCHESTRATOR_QUERY_TIMEOUT_MS),
    query: {
      ...query,
      tags: ['civitai', ...(query.tags ?? [])],
      fromDate: fromDate?.toISOString(),
      toDate: toDate?.toISOString(),
    },
  }).catch((thrown) => {
    // A rejected client call has no HTTP status. A recognized NETWORK failure
    // (fetch failed / ECONNREFUSED / timeout) is a transient upstream outage →
    // retry-able 503, not an app 500. An unrecognized throw (a real bug in our
    // code) is left to bubble as a 500.
    observeOrchestratorRead(
      'queryWorkflows',
      isOrchestratorReadTimeout(thrown) ? 'timeout' : 'error',
      (performance.now() - readStart) / 1000
    );
    if (isUpstreamNetworkError(thrown))
      throw throwServiceUnavailableError(ORCHESTRATOR_UNAVAILABLE_MESSAGE, thrown);
    throw thrown;
  });
  // Resolve path (the `.catch` did NOT run). A `!data` result is either the pre-response backstop abort
  // (`{ error: TimeoutError, response: undefined }` → timeout) or an upstream error; a `data` result is a
  // success. Exactly one observation per call is recorded (here XOR in the catch above).
  observeOrchestratorRead(
    'queryWorkflows',
    data ? 'ok' : isOrchestratorReadTimeout(error) ? 'timeout' : 'error',
    (performance.now() - readStart) / 1000
  );
  if (!data) {
    throwIfApiKeyBuzzLimitRefusal(error.status, error, token);
    switch (error.status) {
      case 400:
        throw throwBadRequestError(error.detail);
      case 401:
        throw throwAuthorizationError(error.detail);
      case 403:
        throw throwInsufficientFundsError(error.detail);
      case 429:
        throw throwRateLimitError(error.detail);
      case 404:
        // Preserve not-found semantics on the read paths (a deleted/not-owned
        // workflowId) rather than flattening to BAD_REQUEST below.
        throw throwNotFoundError(error.detail);
      default:
        if (error.detail?.startsWith('<!DOCTYPE'))
          throw throwInternalServerError('Generation services down');
        // An unhandled 4xx is a client/validation fault (e.g. a 404 on a deleted or
        // not-owned workflow) — surface as 4xx, not a re-thrown raw error that tRPC
        // maps to 500.
        if (typeof error.status === 'number' && error.status >= 400 && error.status < 500)
          throw throwBadRequestError(error.detail);
        // A genuine upstream 5xx (or status-less network fault) is a transient
        // dependency outage — surface as a retry-able 503 so the polling client
        // backs off, instead of a raw 500 with an empty message that counts
        // against our 500 SLO. Unexpected/unclassified errors still fall through
        // to a raw re-throw (→ 500) so real bugs stay visible.
        if (isUpstreamServerOrNetworkError({ clientError: error, thrown: error }))
          throw throwServiceUnavailableError(ORCHESTRATOR_UNAVAILABLE_MESSAGE, error);
        throw error;
    }
  }
  const { next, items = [] } = data;

  return { nextCursor: next, items: items.map(withoutCallbacks) };
}

export async function getWorkflow({
  path,
  query,
  ...credential
}: Omit<Options<GetWorkflowData>, 'client'> & OrchestratorCredential) {
  const client = orchestratorClientFor(credential);
  // Additive read instrumentation: time ONLY the orchestrator client network call and record exactly one
  // observation (in the `.catch` on a reject, else on the resolve path below). This is the statusUpdate poll
  // hot path — the read the #2883 backstop targets. Purely observational; does NOT change control flow.
  const readStart = performance.now();
  const { data, error } = await clientGetWorkflow({
    client,
    path,
    query,
    // Read backstop: abort a runaway single-workflow read (see constant above). Mirrors
    // queryWorkflows — the statusUpdate poll simply re-fetches, so bounding is safe and
    // caps an orchestrator park from HOL-blocking the shared api pool. The resulting
    // TimeoutError is caught below and mapped to a retry-able 503.
    signal: AbortSignal.timeout(ORCHESTRATOR_GET_TIMEOUT_MS),
  }).catch((thrown) => {
    // The generated client REJECTS (no `{ data, error }` result) when the fetch
    // itself fails — e.g. orchestrator unreachable. The statusUpdate poll fires
    // continuously, so a brief blip here otherwise becomes a wave of raw 500s
    // (TypeError: fetch failed). A recognized network failure → retry-able 503;
    // an unrecognized throw (a real bug) bubbles as a 500.
    observeOrchestratorRead(
      'getWorkflow',
      isOrchestratorReadTimeout(thrown) ? 'timeout' : 'error',
      (performance.now() - readStart) / 1000
    );
    if (isUpstreamNetworkError(thrown))
      throw throwServiceUnavailableError(ORCHESTRATOR_UNAVAILABLE_MESSAGE, thrown);
    throw thrown;
  });
  // Resolve path (the `.catch` did NOT run). A `!data` result is either the pre-response backstop abort
  // (`{ error: TimeoutError, response: undefined }` → timeout, the LOAD-BEARING resolve shape) or an upstream
  // error; a `data` result is a success. Exactly one observation per call (here XOR in the catch above).
  observeOrchestratorRead(
    'getWorkflow',
    data ? 'ok' : isOrchestratorReadTimeout(error) ? 'timeout' : 'error',
    (performance.now() - readStart) / 1000
  );
  if (!data) {
    throwIfApiKeyBuzzLimitRefusal(
      error.status,
      error,
      'token' in credential ? credential.token : ''
    );
    switch (error.status) {
      case 400:
        throw throwBadRequestError(error.detail);
      case 401:
        throw throwAuthorizationError(error.detail);
      case 403:
        throw throwInsufficientFundsError(error.detail);
      case 429:
        throw throwRateLimitError(error.detail);
      case 404:
        // Preserve not-found semantics on the read paths (a deleted/not-owned
        // workflowId) rather than flattening to BAD_REQUEST below.
        throw throwNotFoundError(error.detail);
      default:
        if (error.detail?.startsWith('<!DOCTYPE'))
          throw throwInternalServerError('Generation services down');
        // An unhandled 4xx is a client/validation fault (e.g. a 404 on a deleted or
        // not-owned workflow) — surface as 4xx, not a re-thrown raw error that tRPC
        // maps to 500.
        if (typeof error.status === 'number' && error.status >= 400 && error.status < 500)
          throw throwBadRequestError(error.detail);
        // A genuine upstream 5xx (or status-less network fault) is a transient
        // dependency outage — surface as a retry-able 503 (SERVICE_UNAVAILABLE)
        // with a stable message + the original error preserved as `cause`,
        // instead of re-throwing the raw client error (empty message → tRPC
        // INTERNAL_SERVER_ERROR 500 against our 500 SLO). This is the wave-of-500s
        // root cause for orchestrator.statusUpdate. Unclassified errors still
        // re-throw raw (→ 500) so genuine code bugs stay visible.
        if (isUpstreamServerOrNetworkError({ clientError: error, thrown: error }))
          throw throwServiceUnavailableError(ORCHESTRATOR_UNAVAILABLE_MESSAGE, error);
        throw error;
    }
  }

  return withoutCallbacks(data);
}

export async function submitWorkflow({
  token,
  body,
  query,
  headers,
  source,
  maxAttempts,
}: Options<SubmitWorkflowData> & {
  token: string;
  /**
   * Total submit attempts, default 3. A ledger that counts one workflow per call passes 1: a retried
   * 5xx could otherwise create a second workflow the ledger never sees.
   */
  maxAttempts?: number;
  /**
   * Which submit population this call belongs to, for `orchestrator_submit_duration_seconds{source}`.
   * Defaults to `other`, so a caller that does not opt in can never be silently counted as `generate`.
   * A `query.whatif === true` call is always recorded as `whatIf` regardless of what is passed here —
   * a cost estimate is per-attempt-capped and is a different latency population from a real submit.
   */
  source?: OrchestratorSubmitSource;
}) {
  const client = createOrchestratorClient(token);
  if (!body) throw throwBadRequestError();

  // Refresh any expired or unsigned consumer blob URLs in the workflow steps
  await refreshBlobUrlsInBody(body, client);

  // const steps = body.steps;
  // if (steps.length > 0) {
  //   // At the moment, we mainly have 1 step, but in the future, we might wanna look at the minimum and maximum nsfw level.
  //   const maxNsfwLevel: NSFWLevel | undefined = steps.find((step) => !!step.metadata?.maxNsfwLevel)
  //     ?.metadata?.maxNsfwLevel as NSFWLevel;

  //   body.nsfwLevel = maxNsfwLevel ?? 'xxx';
  // }

  body.upgradeMode = 'manual';

  if (isDev) {
    console.log('------');
    console.log(JSON.stringify({ ...body, tags: ['civitai', ...(body.tags ?? [])] }));
    console.log('------');
  }

  // whatIf is a side-effect-free cost estimate and passes `query:{whatif:true}`;
  // generate passes no whatif. The two get different bounds (see the constants above).
  const isWhatif = (query as { whatif?: boolean } | undefined)?.whatif === true;
  // The queue wording is only for the generation form's submit, where the user has a queue to
  // check. Every other caller (training, scans, comics, resource loads, presets) keeps the same
  // bounds below but the generic copy.
  const unavailableMessage =
    !isWhatif && clampSubmitSource(source) === 'generate'
      ? SUBMIT_MAY_BE_QUEUED_MESSAGE
      : ORCHESTRATOR_UNAVAILABLE_MESSAGE;
  const bounds = boundsCoveringWait(
    isWhatif
      ? { perAttemptTimeoutMs: WHATIF_SUBMIT_ATTEMPT_TIMEOUT_MS }
      : submitBoundsDisabled()
      ? {}
      : { perAttemptTimeoutMs: SUBMIT_ATTEMPT_TIMEOUT_MS, deadlineMs: SUBMIT_DEADLINE_MS },
    query
  );

  // 🔴 The span and the histogram that close this gap are recorded ONE LEVEL DOWN, inside
  // `submitWorkflowWithRetry`, NOT here. That placement is deliberate: image ingestion calls the retry
  // wrapper directly and bypasses this function entirely, so instrumenting here would have left the
  // per-attempt spans and the duration histogram covering DIFFERENT populations — and the attempts↔duration
  // join is the entire point of the instrument. All this function forwards is the `source` label, which is
  // what makes the generate leg separable from the other submit funnels that share the wrapper.
  let result: ClientSubmitResult & { attempts: number };
  try {
    result = await submitWorkflowWithRetry(
      {
        client,
        body: { ...body, tags: ['civitai', ...(body.tags ?? [])] },
        query,
        headers,
      },
      {
        // The default 3 retries on BOTH paths unless the caller caps them (transient orchestrator
        // blips still recover), but bound each attempt so a stuck orchestrator can't park the request and
        // head-of-line-block the api pool; a real submit also gets one overall deadline.
        ...bounds,
        ...(maxAttempts !== undefined && { maxAttempts }),
        // Declared source only. The whatIf coercion is NOT applied here: it lives in the wrapper, which
        // reads `options.query` itself, so a caller that goes DIRECT to the wrapper with a whatIf query
        // is classified the same way this one is. Keeping it here would have made the label's own
        // docstring ("any submit carrying query.whatif === true") false for exactly those callers.
        source,
      }
    );
  } catch (e) {
    // The retry wrapper throws (rather than returning a `{ data:undefined }` result)
    // only on a network/timeout/abort failure of the FINAL attempt — there is no HTTP
    // status to map in the switch below. A recognized transient upstream failure
    // (including the whatIf per-attempt AbortSignal.timeout) → retry-able 503, mirroring
    // the read-path (queryWorkflows/getWorkflow) catch. whatIf's client
    // (useWhatIfFromGraph) degrades a 503 to a default cost estimate, so the user gets
    // an instant fallback instead of a ~90s hang. A genuine code-bug throw bubbles
    // unchanged (→ 500) so real bugs stay visible.
    if (isUpstreamNetworkError(e)) throw throwServiceUnavailableError(unavailableMessage, e);
    throw e;
  }

  // Narrow on `result.data` (not a destructured copy) so this always-throwing
  // guard both exposes `error`/`response` on the failure member here AND narrows
  // `result.data` to defined for the `return` below.
  if (!result.data) {
    const { error, response } = result;
    // Null-guard `error`: on a status-less resolve the client can hand back
    // `{ data: undefined, error: undefined, response: undefined }`, and a bare
    // `error.errors` would then throw a TypeError ("Cannot read properties of
    // undefined") BEFORE the `!response` 503 guard below — surfacing as a raw 500
    // (the exact metric this targets). The `&& error` lets that shape fall through
    // to the 503 mapping instead of crashing.
    let message = orchestratorErrorMessage(error);
    if (
      body.allowMatureContent === false &&
      message === 'Prompt requires mature content but workflow does not allow it'
    ) {
      // `nsfwLevel: 'pg13'` is set for private or epoch resources, sfwOnly workflows and base models
      // that restrict mature generation (output-restrictions.ts).
      if (body.nsfwLevel === 'pg13')
        message =
          'The prompt has been blocked due to mature content, which the resources or workflow in this generation cannot produce';
      else if (body.currencies?.includes('green'))
        message =
          'The prompt has been blocked due to mature content, which is not allowed on this site';
    }

    if (!isProd) {
      console.log('----Workflow Error----');
      console.log({ token });
      console.dir({ error }, { depth: null });
      console.dir({ result }, { depth: null });
      console.log('----Workflow Error Request Body----');
      console.dir(JSON.stringify(body));
      console.log('----Workflow End Error Request Body----');
    }
    try {
      throwOrchestratorFailure({ error, response, message, unavailableMessage, token });
    } catch (e) {
      // Additive: record which attempt received this response and its status, as a
      // non-enumerable property (see `submit-failure.ts`). The thrown error is
      // otherwise unchanged.
      if (typeof response?.status === 'number')
        annotateOrchestratorSubmitFailure(e, { attempt: result.attempts, status: response.status });
      throw e;
    }
  }

  return withoutCallbacks(result.data);
}

type SubmitOptions = Options<SubmitWorkflowData, false>;
type ClientSubmitResult = Awaited<ReturnType<typeof clientSubmitWorkflow>>;

/**
 * Merge the ambient W3C trace context into an outbound submit's headers WITHOUT clobbering anything the
 * caller set (caller-supplied values always win, per-key).
 *
 * Why this is not a one-line spread: `@civitai/orchestration-client`'s `headers` is a UNION — a plain record, a
 * `Headers` instance, or a `[name, value][]` array. Spreading a `Headers` instance yields `{}`, which
 * would silently DROP every header the caller set; spreading an array yields index keys. So the plain
 * record (the only shape any caller in this repo actually uses today) is spread, and the other two are
 * normalized through `new Headers()` and only filled in where a key is absent. When tracing is disabled
 * the propagator is the API no-op, `traceContextHeaders()` is empty, and this returns the caller's value
 * by reference — byte-identical behavior to before.
 */
export function withTraceHeaders(existing: SubmitOptions['headers']): SubmitOptions['headers'] {
  const traceHeaders = traceContextHeaders();
  if (Object.keys(traceHeaders).length === 0) return existing;
  if (existing == null) return traceHeaders;
  if (typeof existing === 'object' && !Array.isArray(existing) && !(existing instanceof Headers))
    return { ...traceHeaders, ...(existing as Record<string, unknown>) };
  const merged = new Headers(existing as HeadersInit);
  for (const [key, value] of Object.entries(traceHeaders))
    if (!merged.has(key)) merged.set(key, value);
  return merged;
}

export type SubmitWorkflowRetryOptions = {
  /** Max total submit attempts (initial + retries). Default 3. */
  maxAttempts?: number;
  /** Base backoff in ms; delay before retry N = baseDelayMs * 3 ** (N - 1). Default 500. */
  baseDelayMs?: number;
  /**
   * Bounds EACH attempt with a FRESH timeout signal created per loop iteration — a fired
   * timeout aborts only that one attempt and the loop may still retry. The aborted attempt
   * surfaces a `TimeoutError`. For a whatIf the loop treats it as a transient failure → backoff
   * + retry until `maxAttempts`; for any other submit it stops there, because the attempt may
   * have been accepted and may still be in flight. `undefined` ⇒ unbounded attempts.
   */
  perAttemptTimeoutMs?: number;
  /**
   * One deadline for the whole call, attempts and backoff included. An attempt's budget is
   * capped by what remains, and no new attempt (or backoff) starts once too little remains;
   * the last attempt's result or error is then returned as the final one. `undefined` ⇒ none.
   */
  deadlineMs?: number;
  /**
   * Invoked right before each backoff sleep — useful for logging/metrics. This is ADDITIONAL to the
   * built-in `orchestrator_submit_retries_total` increment, which fires first and unconditionally: a
   * caller that supplies its own hook (or whose hook throws) can never suppress the counter.
   */
  onRetry?: (info: { attempt: number; status?: number; delayMs: number }) => void;
  /**
   * Which submit population this call belongs to, for the `source` label on every submit metric.
   * Defaults to `other` so a new caller can never be silently counted as `generate`. See
   * `orchestrator-submit-metrics.ts` for why this label is load-bearing.
   */
  source?: OrchestratorSubmitSource;
};

/**
 * Thin wrapper around the `@civitai/orchestration-client` `submitWorkflow` that re-submits on
 * transient infra failures (5xx responses, or a network error / no response) with
 * bounded exponential backoff. 4xx responses are returned immediately — client
 * errors won't recover. Returns the raw client result of the final attempt plus an
 * `attempts` count; callers keep their own error handling/logging.
 *
 * It does NOT add an idempotency key. If the same workflow must not be duplicated
 * when a 500 actually created it server-side, the CALLER must set `body.externalId`
 * (the orchestrator dedupes on `(userId, externalId)`); the same body — and thus
 * the same key — is reused across every retry here.
 *
 * 🔴 This is where every RETRY-WRAPPED orchestrator submit is instrumented — the span, the duration
 * histogram and the retries counter all live here rather than in `submitWorkflow`, because every caller
 * of `submitWorkflow` reaches this function but not the reverse: image ingestion calls this directly.
 * Instrumenting a level up would have left the per-attempt spans covering one population and the
 * duration histogram covering another, contaminating exactly the attempts↔duration join the instrument
 * exists to make. It is NOT the app's only route to `POST /v2/consumer/workflows` — five call sites use
 * the generated client directly and are invisible to every instrument here; they are enumerated in
 * `orchestrator-submit-metrics.ts`, and the metric help strings say so. Observability only — no
 * control-flow, error-mapping or timing change.
 */
export async function submitWorkflowWithRetry(
  options: SubmitOptions,
  retryOptions: SubmitWorkflowRetryOptions = {}
): Promise<ClientSubmitResult & { attempts: number }> {
  // A whatIf is always its own population regardless of what the caller declared: it is a
  // side-effect-free cost estimate, per-attempt-capped at 8s, and blending it into `generate` would drag
  // the very figure this metric exists to produce. Derived HERE, from `options.query`, so a caller that
  // reaches the wrapper directly is classified the same way one going through `submitWorkflow` is.
  const source: OrchestratorSubmitSource =
    (options.query as { whatif?: boolean } | undefined)?.whatif === true
      ? 'whatIf'
      : clampSubmitSource(retryOptions.source);
  // Whole-call timing: all attempts plus their backoff — the interval the CALLER actually parks on, and
  // the only figure directly comparable against a procedure's own wall time. Per-attempt resolution is
  // carried by the child spans and the retries counter, not by splitting this into N observations.
  const submitStart = performance.now();
  const elapsedSeconds = () => (performance.now() - submitStart) / 1000;
  // Written by the loop at the top of every iteration, so the attempt count is readable even on the paths
  // where the loop THROWS rather than returning a result that carries `attempts`. Without it the span's
  // `attempts` attribute was absent on exactly one of the two park shapes it exists to tell apart: a
  // network failure that exhausts all three attempts THROWS, so the ~95s span it produced carried no
  // attempt count at all — while the comment below claimed the attribute settled that case. (The fired
  // AbortSignal.timeout park RESOLVES instead, which is why the gap read as covered and was not.)
  const progress = { attempts: 0 };

  return await withSpan(
    'orchestrator:submit',
    { 'orchestrator.submit.source': source },
    async () => {
      let result: ClientSubmitResult & { attempts: number };
      try {
        result = await submitWorkflowRetryLoop(options, retryOptions, source, progress);
      } catch (e) {
        // Exactly one observation per submit — here on the throw path, XOR on the resolve path below.
        // A throw out of the loop is the FINAL attempt's network/timeout/abort failure.
        observeOrchestratorSubmit(
          source,
          isOrchestratorReadTimeout(e) ? 'timeout' : 'error',
          elapsedSeconds()
        );
        setActiveSpanAttributes({ 'orchestrator.submit.attempts': progress.attempts });
        throw e;
      }
      // Resolve path. `data` ⇒ ok; a `!data` result is either the status-less resolve shape a fired
      // per-attempt `AbortSignal.timeout` produces (`{ error: TimeoutError, response: undefined }` →
      // timeout) or an upstream error.
      observeOrchestratorSubmit(
        source,
        result.data
          ? 'ok'
          : isOrchestratorReadTimeout('error' in result ? result.error : undefined)
          ? 'timeout'
          : 'error',
        elapsedSeconds()
      );
      // Stamp the attempts count the wrapper has always returned and every caller has always
      // discarded. Set INSIDE the callback, where `orchestrator:submit` is the active span — outside
      // it the active span is the caller's, and the attribute would land on the wrong span. On this
      // span it correlates directly with the span's own duration, which is what distinguishes a ~95s
      // park that is `3 x 30s` from one that is a single 95s attempt; a counter alone cannot make that
      // join. Cardinality-free (a span attribute, not a label).
      setActiveSpanAttributes({ 'orchestrator.submit.attempts': result.attempts });
      if (result.data) result.data = withoutCallbacks(result.data);
      return result;
    }
  );
}

/**
 * The retry loop itself. Split out from `submitWorkflowWithRetry` purely so the whole-call timing and the
 * parent span can bracket every exit path (return AND throw) without a `finally` that cannot see the
 * outcome.
 */
async function submitWorkflowRetryLoop(
  options: SubmitOptions,
  {
    maxAttempts = 3,
    baseDelayMs = 500,
    perAttemptTimeoutMs,
    deadlineMs,
    onRetry,
  }: SubmitWorkflowRetryOptions,
  source: OrchestratorSubmitSource,
  progress: { attempts: number }
): Promise<ClientSubmitResult & { attempts: number }> {
  let lastError: unknown;
  // Date.now (not performance.now) so the deadline and the timers that enforce it share a clock.
  const deadlineAt = deadlineMs == null ? undefined : Date.now() + deadlineMs;
  const remainingMs = () => (deadlineAt == null ? Infinity : deadlineAt - Date.now());
  // A timed-out attempt may have been accepted, and may still be in flight. A retry is only safe
  // when nothing is persisted (whatIf): a keyed retry would rely on the orchestrator's
  // `(user, externalId)` dedupe being atomic against an in-flight first attempt, which is
  // unverified. So a timed-out real submit is never retried.
  const ambiguousRetryIsSafe = source === 'whatIf';
  // Whether another attempt may start after `delayMs` of backoff. A retry must have at least the
  // budget the caller's `wait` needs: one that would be cut off before its wait could end is a
  // second (charged) workflow followed by a failure.
  const minAttemptMs = Math.max(MIN_SUBMIT_ATTEMPT_MS, waitFloorMs(options.query) ?? 0);
  const canStartAnother = (delayMs: number) => remainingMs() - delayMs >= minAttemptMs;

  // Count the retry BEFORE handing control to the caller's own hook, so neither a caller that supplies
  // one nor a caller whose hook throws can suppress the counter. Wiring this at all is the fix for a
  // three-year blind spot: `onRetry` shipped with the wrapper and had ZERO call sites, so a 3x latency
  // multiplier on the most expensive tRPC procedure on the platform was entirely unobservable.
  const instrumentedOnRetry = (info: { attempt: number; status?: number; delayMs: number }) => {
    observeOrchestratorSubmitRetry(source, info.attempt, classifySubmitRetryOutcome(info.status));
    onRetry?.(info);
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    progress.attempts = attempt;
    let result: ClientSubmitResult | undefined;
    // This attempt's budget: its own cap, further capped by what is left of the deadline.
    const budgetMs = Math.min(perAttemptTimeoutMs ?? Infinity, remainingMs());
    const attemptTimer = Number.isFinite(budgetMs) ? timeoutSignal(budgetMs) : undefined;
    const isFinal = () => attempt >= maxAttempts;
    try {
      // PER-ATTEMPT span. Without it a retried submit and a single slow submit are the same
      // observation: one long parent interval. With it a ~95s park resolves into either three
      // ~30s children (the Orleans-default retry multiplier) or one ~95s child, which is the
      // difference between "cap the attempt" and "the callee hangs" as the correct fix.
      result = await withSpan(
        'orchestrator:submit:attempt',
        { 'orchestrator.submit.attempt': attempt, 'orchestrator.submit.maxAttempts': maxAttempts },
        async () => {
          // Bound this attempt with a FRESH timeout signal (created inside the loop) so a
          // fired deadline aborts only this attempt — the loop still retries with a new
          // budget. If the caller already passed a signal, compose so either source aborts.
          const attemptOptions = {
            ...options,
            // Propagate W3C trace context ACROSS the service boundary. The api pool emits no
            // client-kind spans at all (HttpInstrumentation is narrowed to inbound-only, and the
            // orchestrator client is fetch/undici which was never auto-instrumented), so nothing
            // outbound has ever carried a traceparent and the orchestrator — which IS instrumented —
            // could never join the trace. Injected per ATTEMPT, inside the attempt span, so the
            // orchestrator's spans parent onto the attempt that actually made the call rather than
            // all three collapsing onto one id. Caller-supplied headers always win, per-key.
            headers: withTraceHeaders(options.headers),
            ...(attemptTimer == null
              ? {}
              : {
                  signal: options.signal
                    ? AbortSignal.any([options.signal, attemptTimer.signal])
                    : attemptTimer.signal,
                }),
          };
          return clientSubmitWorkflow(attemptOptions);
        }
      );
    } catch (e) {
      // Network failure / no response. Out of retries → surface it like a direct call would.
      lastError = e;
      const timedOut = !!attemptTimer?.signal.aborted;
      if (isFinal() || (timedOut && !ambiguousRetryIsSafe)) throw e;
      const delayMs = submitWorkflowBackoffMs(baseDelayMs, attempt);
      if (!canStartAnother(delayMs)) throw e;
      await submitWorkflowBackoff({
        attempt,
        status: undefined,
        baseDelayMs,
        onRetry: instrumentedOnRetry,
      });
      continue;
    } finally {
      attemptTimer?.clear();
    }

    const status = result.response?.status;
    const retryable = !result.data && (status == null || status >= 500);
    const timedOut = !result.data && !!attemptTimer?.signal.aborted;
    if (
      !retryable ||
      isFinal() ||
      (timedOut && !ambiguousRetryIsSafe) ||
      !canStartAnother(submitWorkflowBackoffMs(baseDelayMs, attempt))
    ) {
      return Object.assign(result, { attempts: attempt });
    }

    await submitWorkflowBackoff({ attempt, status, baseDelayMs, onRetry: instrumentedOnRetry });
  }

  // Only reachable if maxAttempts < 1 or every attempt threw without re-throwing above.
  throw lastError ?? new Error('submitWorkflowWithRetry: no attempts were made');
}

async function submitWorkflowBackoff({
  attempt,
  status,
  baseDelayMs,
  onRetry,
}: {
  attempt: number;
  status?: number;
  baseDelayMs: number;
  onRetry?: SubmitWorkflowRetryOptions['onRetry'];
}) {
  const delayMs = submitWorkflowBackoffMs(baseDelayMs, attempt);
  onRetry?.({ attempt, status, delayMs });
  await new Promise((resolve) => setTimeout(resolve, delayMs));
}

function submitWorkflowBackoffMs(baseDelayMs: number, attempt: number) {
  return baseDelayMs * 3 ** (attempt - 1);
}

// Below this much remaining deadline, a further attempt is not started: it could not complete.
const MIN_SUBMIT_ATTEMPT_MS = 1_000;

/**
 * A timeout signal built on `setTimeout` rather than `AbortSignal.timeout`, so it is cleared when
 * the attempt settles (no timer outlives the request) and follows the same clock as the deadline.
 * Aborts with a `TimeoutError`, the shape `isUpstreamNetworkError` and the metrics classify.
 */
function timeoutSignal(ms: number) {
  const controller = new AbortController();
  const timer = setTimeout(
    () =>
      controller.abort(
        new DOMException(`orchestrator submit attempt timed out after ${ms}ms`, 'TimeoutError')
      ),
    Math.max(0, ms)
  );
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

export async function cancelWorkflow({
  workflowId,
  throwOnError,
  ...credential
}: z.infer<typeof workflowIdSchema> &
  OrchestratorCredential & {
    /**
     * Surface a non-2xx cancel as a throw carrying the HTTP `status`, as `deleteWorkflow`; OFF keeps
     * every existing caller.
     */
    throwOnError?: boolean;
  }): Promise<number | undefined> {
  const client = orchestratorClientFor(credential);

  const result = await clientUpdateWorkflow({
    client,
    path: { workflowId },
    body: { status: 'canceled' },
  });
  const status = result?.response?.status;
  if (throwOnError && result?.error) {
    throw Object.assign(
      new Error(`cancelWorkflow failed for ${workflowId}: ${JSON.stringify(result.error)}`),
      { status }
    );
  }
  return status;
}

export async function deleteWorkflow({
  workflowId,
  throwOnError,
  signal,
  ...credential
}: z.infer<typeof workflowIdSchema> &
  OrchestratorCredential & {
    /**
     * Surface a non-2xx teardown as a throw. OFF by default, preserving the historical behaviour of
     * every existing caller: `createOrchestratorClient` sets no `throwOnError`, so the generated
     * client RESOLVES on an HTTP error and this function has always reported success for a delete
     * that did not happen. Opt in wherever the difference is load-bearing — `assertWorkflowOwner`
     * does, because "we tore down the mis-attributed workflow" is the one claim it must not overstate.
     */
    throwOnError?: boolean;
    /** Bound the call. Unset leaves it unbounded, as it has always been. */
    signal?: AbortSignal;
  }) {
  const client = orchestratorClientFor(credential);

  const result = await clientDeleteWorkflow({ client, path: { workflowId }, signal });
  if (throwOnError && result?.error)
    throw new Error(`deleteWorkflow failed for ${workflowId}: ${JSON.stringify(result.error)}`);
}

export async function deleteManyWorkflows({
  workflowIds,
  token,
}: {
  workflowIds: string[];
  token: string;
}) {
  const client = createOrchestratorClient(token);

  await Promise.all(
    workflowIds.map((workflowId) => clientDeleteWorkflow({ client, path: { workflowId } }))
  );
}

export async function updateWorkflow({
  workflowId,
  token,
  throwOnError,
  signal,
  ...body
}: UpdateWorkflowRequest & {
  token: string;
  workflowId: string;
  /** Bounds the write; the read-back after it is not. */
  signal?: AbortSignal;
  /**
   * Surface a refused update (the orchestrator's 400 for an unlock it won't charge, a 403 for
   * insufficient Buzz) as a throw. Off by default, as for `deleteWorkflow`: the generated client
   * resolves on an HTTP error, and the metadata writers have always treated a failed write as done.
   */
  throwOnError?: boolean;
}) {
  const client = createOrchestratorClient(token);

  const { error, response } = await clientUpdateWorkflow({
    client,
    path: { workflowId },
    body,
    ...(signal ? { signal } : {}),
  });
  if (throwOnError && !response?.ok)
    throwOrchestratorFailure({ error, response, message: orchestratorErrorMessage(error), token });
  return await getWorkflow({ token, path: { workflowId } });
}

/**
 * The App Blocks output unlock's write: `allowMatureContent: true`, bounded by `signal`, with no
 * read-back. Two failures are REPORTED rather than thrown, because the caller answers them
 * differently from an error:
 *   - `insufficient-funds`: the orchestrator's 403, it could not take the yellow charge;
 *   - `no-response`: no HTTP response at all (the client resolves with `response: undefined` when
 *     the fetch throws, our `signal` firing included), or a 5xx. Either way the write may have
 *     landed or still be in flight, so the caller must not treat it as failed.
 * Every other failure throws as `throwOrchestratorFailure` maps it.
 */
export async function liftWorkflowMatureRestriction({
  token,
  workflowId,
  signal,
}: {
  token: string;
  workflowId: string;
  signal?: AbortSignal;
}): Promise<{ outcome: 'lifted' | 'insufficient-funds' | 'no-response' }> {
  const client = createOrchestratorClient(token);
  const { error, response } = await clientUpdateWorkflow({
    client,
    path: { workflowId },
    body: { allowMatureContent: true },
    ...(signal ? { signal } : {}),
  });
  if (!response || response.status >= 500) return { outcome: 'no-response' };
  if (response.status === 403) return { outcome: 'insufficient-funds' };
  if (!response.ok)
    throwOrchestratorFailure({ error, response, message: orchestratorErrorMessage(error), token });
  return { outcome: 'lifted' };
}

/**
 * Moves the workflow's pending downloads to the high lane. With `whatif` the orchestrator prices the
 * change without charging for it.
 */
export async function setWorkflowDownloadPriority({
  token,
  workflowId,
  whatif,
}: {
  token: string;
  workflowId: string;
  whatif?: boolean;
}) {
  const client = createOrchestratorClient(token);
  const { data, error, response } = await clientUpdateWorkflow({
    client,
    path: { workflowId },
    body: { downloadPriority: 'high' },
    ...(whatif ? { query: { whatif: true } } : {}),
  });

  if (!response?.ok)
    throwOrchestratorFailure({ error, response, message: orchestratorErrorMessage(error), token });

  // The 200 body is the updated workflow — with `whatif`, the priced one it would become.
  return withoutCallbacks(data) as
    | (Workflow & { cost?: { fixed?: Record<string, number> | null } })
    | undefined;
}

function orchestratorErrorMessage(error: unknown) {
  const errors =
    typeof error !== 'string' && error
      ? (error as { errors?: Record<string, string[]> }).errors
      : undefined;
  // The orchestrator keys each error by the request field it concerns; the keys' brackets would fail
  // `isLikelySafeMessage`, so only the messages are forwarded.
  const messages = Object.values(errors ?? {}).flat();
  return messages.length
    ? messages.join(',\n')
    : handleError(error as Parameters<typeof handleError>[0]);
}

/**
 * Maps a failed orchestrator call onto the app's errors. 403 means insufficient funds — a caller
 * where it does not must handle 403 first.
 */
export function throwOrchestratorFailure({
  error,
  response,
  message,
  unavailableMessage = ORCHESTRATOR_UNAVAILABLE_MESSAGE,
  token,
}: {
  error: unknown;
  response: Response | undefined;
  message: string | undefined;
  /** The token the call was sent with: it names whose Buzz limit an over-limit refusal is. */
  token: string;
  /** The 503's copy for a status-less failure or an upstream 5xx. */
  unavailableMessage?: string;
}): never {
  // LOAD-BEARING: `createOrchestratorClient` does NOT set `throwOnError`, so the
  // @civitai/orchestration-client RESOLVES (it does NOT reject) when the underlying fetch throws —
  // a network failure OR a fired per-attempt `AbortSignal.timeout` both come back as
  // `{ error, response: undefined }`. We must map that to a retry-able 503 — mirroring the
  // read-path (queryWorkflows/getWorkflow) default — BEFORE the `response.status` switch
  // below, which would otherwise crash on `undefined.status` (→ a raw 500). A status-less
  // result is NEVER a valid success: treat it as transient → 503 (with the original error
  // preserved as `cause`), never re-throw raw / crash.
  if (!response) {
    throw throwServiceUnavailableError(unavailableMessage, error);
  }
  throwIfApiKeyBuzzLimitRefusal(response.status, error, token);
  switch (response.status) {
    case 400:
      throw throwBadRequestError(message);
    case 401:
      throw throwAuthorizationError(message);
    case 403:
      throw throwInsufficientFundsError(message);
    case 429: {
      // Preserve rate-limit semantics: TOO_MANY_REQUESTS (not a flattened
      // BAD_REQUEST), so the client can back off AND the tRPC onError Axiom-skip
      // for TOO_MANY_REQUESTS keeps a 429 storm off the event loop.
      // Not "too many jobs" for every 429: a free-tier quota 429 carries its own detail.
      const retryAfter = getRetryAfterSeconds(response);
      const reason = message || 'Too many requests right now.';
      // A detail that already says when to retry is left as it is.
      if (!retryAfter) throw throwRateLimitError(reason);
      if (/try again|retry/i.test(reason)) throwRateLimited(rateLimitMetaFor(retryAfter), reason);
      const wait =
        retryAfter === 1
          ? 'a second'
          : retryAfter < 120
          ? `about ${retryAfter} seconds`
          : `about ${Math.ceil(retryAfter / 60)} minutes`;
      throwRateLimited(
        rateLimitMetaFor(retryAfter),
        `${reason}${/[.!?]$/.test(reason) ? '' : '.'} Please try again in ${wait}.`
      );
    }
    default:
      // An unhandled 4xx from the orchestrator is a client/validation fault
      // (e.g. "<resource> is not enabled for generation. Please contact …"),
      // not a server error. Surface it as a 4xx instead of re-throwing a raw
      // error that tRPC maps to INTERNAL_SERVER_ERROR (500).
      if (typeof response.status === 'number' && response.status >= 400 && response.status < 500)
        throw throwBadRequestError(message);
      // A genuine upstream 5xx — an orchestrator HTTP 500, or a gateway/LB HTML
      // error page (which arrives as a 5xx body starting with `<!DOCTYPE`) — is a
      // TRANSIENT dependency outage, NOT this app's own fault: a retry-able 503 with the
      // ORIGINAL client error preserved as `cause`, which `buildServerFaultErrorLog` needs to
      // un-mask the real message.
      if (
        isUpstreamServerOrNetworkError({
          clientError: { status: response.status },
          thrown: error,
        })
      )
        throw throwServiceUnavailableError(unavailableMessage, error);
      // Anything else (a non-4xx/5xx anomaly with no `data` — e.g. a malformed
      // "success", a genuine bug) stays a 500 so real problems remain visible, carrying the
      // ORIGINAL error as `cause`. When `error` is nullish here, synthesize a defined Error so
      // `throwInternalServerError`'s `(error as any).message` read can't itself throw a
      // spurious TypeError.
      throw throwInternalServerError(
        error ?? new Error('orchestrator returned no data', { cause: error })
      );
  }
}

export async function patchWorkflows({
  input,
  token,
  throwOnError,
}: {
  input: PatchWorkflowParams[];
  token: string;
  /** Throw on a non-2xx, such as a failed `test` op. Off, a refused patch resolves unseen. */
  throwOnError?: boolean;
}) {
  const client = createOrchestratorClient(token);
  await Promise.all(
    input.map(async ({ workflowId, patches }) => {
      const result = await patchWorkflow({ client, body: patches, path: { workflowId } });
      if (throwOnError && result?.error)
        throw Object.assign(
          new Error(`patchWorkflows failed for ${workflowId}: ${JSON.stringify(result.error)}`),
          { status: result.response?.status }
        );
    })
  );
}

export async function patchWorkflowTags({
  input,
  token,
}: {
  input: TagsPatchSchema[];
  token: string;
}) {
  const client = createOrchestratorClient(token);
  await Promise.all(
    input.map(async ({ workflowId, tag, op }) => {
      if (op === 'add') await addWorkflowTag({ client, body: tag, path: { workflowId } });
      if (op === 'remove') await removeWorkflowTag({ client, path: { workflowId, tag } });
    })
  );
}

const MAX_BLOB_DEPTH = 20;

type BlobRef = { blobId: string; apply: (url: string) => void };

export async function refreshBlobUrlsInBody(
  body: WorkflowTemplateWritable,
  client: ReturnType<typeof createOrchestratorClient>
) {
  const refs = collectBlobRefs(body);
  if (refs.length === 0) return;

  // Refresh each distinct blob once, then apply the fresh URL to every occurrence.
  const refsByBlobId = new Map<string, BlobRef[]>();
  for (const ref of refs) {
    const group = refsByBlobId.get(ref.blobId);
    if (group) group.push(ref);
    else refsByBlobId.set(ref.blobId, [ref]);
  }

  await Promise.all(
    [...refsByBlobId].map(async ([blobId, group]) => {
      // Set only when the orchestrator ANSWERED that the blob is gone — the same
      // signals `refreshBlobsService` treats as 'gone'. A throw (network, timeout)
      // or any other answer leaves it unset: that says nothing about the blob.
      let missing = false;
      try {
        const { data, response } = await refreshBlob({ client, path: { blobId } });
        if (!data?.url) {
          missing = response?.status === 404 || !!data?.blockedReason || data?.available === false;
          throw new Error('Refresh endpoint returned no URL data');
        }
        for (const ref of group) ref.apply(data.url);
      } catch (error) {
        logToAxiom({ type: 'error', name: 'blob-refresh-failed', blobId, error: safeError(error) });
        const refusal = new TRPCError({
          code: 'BAD_REQUEST',
          message: `Failed to refresh image URL for blob: ${blobId}. Please try uploading the image again.`,
        });
        if (missing) annotateOrchestratorMissingBlob(refusal);
        throw refusal;
      }
    })
  );
}

// Walk the workflow body and, for each consumer blob URL that needs refreshing, capture a
// setter that writes the fresh URL back at the spot it was found — no path bookkeeping.
export function collectBlobRefs(body: unknown): BlobRef[] {
  const refs: BlobRef[] = [];

  const visit = (value: unknown, apply: (url: string) => void, depth: number) => {
    if (depth > MAX_BLOB_DEPTH || !value) return;

    if (typeof value === 'string') {
      const blobId = refreshableBlobId(value);
      if (blobId) refs.push({ blobId, apply });
    } else if (Array.isArray(value)) {
      value.forEach((item, i) => visit(item, (url) => (value[i] = url), depth + 1));
    } else if (typeof value === 'object') {
      const obj = value as Record<string, unknown>;
      for (const key of Object.keys(obj)) visit(obj[key], (url) => (obj[key] = url), depth + 1);
    }
  };

  visit(body, () => undefined, 0);
  return refs;
}
