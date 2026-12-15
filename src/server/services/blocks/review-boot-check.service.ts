import { clampReviewSandbox, intersectSandbox } from '~/components/AppBlocks/sandbox';
import { env } from '~/env/server';
import { FLIPT_FEATURE_FLAGS, getFliptVariant } from '~/server/flipt/client';
import { logToAxiom } from '~/server/logging/client';
import {
  recordReviewBootCheck,
  type BOOT_CHECK_UNAVAILABLE_REASONS,
} from '~/server/prom/app-block-boot-check.metrics';
import { SHARED_REVIEW_PROBE_MOD_USER_ID } from '~/server/services/blocks/apps-pipeline.service';
import { redactBuildFailureExcerpt } from '~/server/services/blocks/build-failure-reason';
import {
  signReviewAccessToken,
  withReviewEntryToken,
} from '~/server/services/blocks/review-session';
import { fetchTimeoutSignal } from '~/server/utils/fetch-timeout';
import { BLOCK_READY_TIMEOUT_MS } from '~/shared/constants/block-ready.constants';
import {
  BOOT_CHECK_HOLD_CLEAR_REASON,
  BOOT_CHECK_READY_WINDOW_SECONDS,
  type ReviewBootCheckMode,
  type ReviewBootCheckRecord,
  type ReviewBootCheckRecordedMode,
  type ReviewBootCheckResult,
} from '~/shared/utils/review-boot-check';

/**
 * App Block review BOOT CHECK, the server half. What the check is for, the rollout modes and the
 * boot-check hold: `~/shared/utils/review-boot-check`.
 *
 * The checker's contract (`APP_BLOCK_BOOT_CHECK_URL`):
 *
 *   POST <base>/v1/boot-check  { url, blockId, blockInstanceId, sandbox, timeoutMs }
 *   200 { result: 'passed' | 'failed', ms, messagesSeen[], consoleErrors[],
 *         failedRequests[{ url, status, contentType }], nonJsModuleResponses }
 *
 * `nonJsModuleResponses` is a COUNT (scripts the browser refused for a non-JavaScript type).
 *
 * Anything else is `unavailable` (fail-open). A 4xx means this client and the checker disagree
 * about the contract: still `unavailable`, but logged at error level, not retried, and counted
 * under `reason="contract"`.
 */

/**
 * The client-side cap on one checker call. Above the checker's own 30 s hard cap, so its 503 (and
 * the reason in it) arrives before this client gives up.
 */
export const BOOT_CHECK_CLIENT_TIMEOUT_MS = 35_000;
/** The pause before the single retry of an `unavailable` attempt. */
export const BOOT_CHECK_RETRY_DELAY_MS = 2_000;
/**
 * Longest `firstError` stored on the detail. Moderators never read it (`reviewDetailForModerator`
 * drops it); the author reads it only as the redacted excerpt of an ENFORCED failure
 * (`bootCheckFailureExcerpt`).
 */
const FIRST_ERROR_MAX_CHARS = 300;

/** The rollout mode. Any answer other than `shadow` / `enforce`, a read error included, is off. */
export async function readReviewBootCheckMode(): Promise<ReviewBootCheckMode> {
  try {
    const variant = await getFliptVariant(FLIPT_FEATURE_FLAGS.APP_BLOCKS_REVIEW_BOOT_CHECK);
    return variant === 'shadow' || variant === 'enforce' ? variant : 'off';
  } catch {
    return 'off';
  }
}

/** Why a check is `unavailable`: the metric's `reason` label (`none` for passed / failed). */
export type BootCheckUnavailableReason = (typeof BOOT_CHECK_UNAVAILABLE_REASONS)[number];

/** One attempt's outcome, before it is reduced to the stored record. */
export type BootCheckAttempt = {
  result: ReviewBootCheckResult;
  ms: number | null;
  messagesSeen: string[];
  firstError: string | null;
  /** Why an attempt is `unavailable` (logged, never stored). */
  reason?: string;
  /** The closed reason label for an `unavailable` attempt. */
  unavailableReason?: BootCheckUnavailableReason;
};

function unavailable(label: BootCheckUnavailableReason, reason: string): BootCheckAttempt {
  return {
    result: 'unavailable',
    ms: null,
    messagesSeen: [],
    firstError: null,
    reason,
    unavailableReason: label,
  };
}

function stringList(v: unknown, max = 50): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((s): s is string => typeof s === 'string').slice(0, max);
}

/**
 * Make a checker-reported message safe to store and show: the entry token is a credential
 * (`mr=` in the preview URL, which a browser error can quote), and the text is the app's own
 * output, so it is reduced to one bounded line.
 */
export function sanitizeBootError(raw: string): string {
  const oneLine = raw
    .replace(/([?&])mr=[^&#\s"')]*/g, '$1mr=[redacted]')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return oneLine.length > FIRST_ERROR_MAX_CHARS
    ? `${oneLine.slice(0, FIRST_ERROR_MAX_CHARS - 1)}…`
    : oneLine;
}

/**
 * The first thing an author can act on: a console error, else how many scripts were served with
 * a non-JavaScript type (the checker reports that as a count, `nonJsModuleResponses`).
 */
export function firstBootError(body: {
  consoleErrors?: unknown;
  nonJsModuleResponses?: unknown;
}): string | null {
  const consoleError = stringList(body.consoleErrors).find((s) => s.trim().length > 0);
  if (consoleError) return sanitizeBootError(consoleError);
  const n = body.nonJsModuleResponses;
  if (typeof n === 'number' && Number.isInteger(n) && n > 0) {
    return n === 1
      ? '1 script was served as non-JavaScript'
      : `${n} scripts were served as non-JavaScript`;
  }
  return null;
}

/** The checker's own reason on a non-200, for the log line (never stored). */
async function checkerReason(res: Response): Promise<string> {
  try {
    const text = (await res.text()).slice(0, 500);
    try {
      const body = JSON.parse(text) as { reason?: unknown; error?: unknown };
      const r = body.reason ?? body.error;
      if (typeof r === 'string') return sanitizeBootError(r);
    } catch {
      /* not JSON: use the text */
    }
    return sanitizeBootError(text);
  } catch {
    return '';
  }
}

export type BootCheckRequest = {
  url: string;
  blockId: string;
  blockInstanceId: string;
  sandbox: string;
  timeoutMs: number;
};

/** One call to the checker. Never throws: every failure is `unavailable`. */
export async function callBootChecker(
  request: BootCheckRequest,
  deps: {
    baseUrl: string;
    fetchImpl?: typeof fetch;
    signalFactory?: (ms: number) => AbortSignal | undefined;
  }
): Promise<BootCheckAttempt> {
  const doFetch = deps.fetchImpl ?? fetch;
  const signalFactory = deps.signalFactory ?? ((ms: number) => fetchTimeoutSignal(ms));
  let res: Response;
  try {
    res = await doFetch(`${deps.baseUrl.replace(/\/$/, '')}/v1/boot-check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
      signal: signalFactory(BOOT_CHECK_CLIENT_TIMEOUT_MS),
    });
  } catch (err) {
    return unavailable(
      'network',
      `checker request failed: ${err instanceof Error ? err.name : 'error'}`
    );
  }
  if (res.status >= 400 && res.status < 500) {
    // A 4xx is this client's request the checker refused: a contract mismatch, not an outage.
    const why = await checkerReason(res);
    // eslint-disable-next-line no-console
    console.error(`[review-boot-check] checker refused the request (${res.status}): ${why}`);
    return unavailable('contract', `checker answered ${res.status}: ${why}`);
  }
  if (res.status !== 200) {
    return unavailable('server', `checker answered ${res.status}: ${await checkerReason(res)}`);
  }
  let body: Record<string, unknown>;
  try {
    const parsed = (await res.json()) as unknown;
    if (!parsed || typeof parsed !== 'object')
      return unavailable('body', 'checker body is not an object');
    body = parsed as Record<string, unknown>;
  } catch {
    return unavailable('body', 'checker body is not JSON');
  }
  if (body.result !== 'passed' && body.result !== 'failed') {
    return unavailable('body', 'checker body has no result');
  }
  // 🔴 `passed` only means a BLOCK_READY message arrived; see `decideBootCheckSettle` for why that
  // is not yet proof the app booted.
  return {
    result: body.result,
    ms: typeof body.ms === 'number' && Number.isFinite(body.ms) ? Math.round(body.ms) : null,
    // The app's own messages can quote the preview URL, so the entry token goes here too.
    messagesSeen: stringList(body.messagesSeen).map(sanitizeBootError),
    firstError: body.result === 'failed' ? firstBootError(body) : null,
  };
}

let warnedUnconfigured = false;
/** Test seam: forget that the missing-URL warning was logged. */
export function resetBootCheckWarningsForTests(): void {
  warnedUnconfigured = false;
}

/** The request a check is for: its block id, version (for the log) and the manifest's sandbox. */
export type ReviewTarget = { slug: string | null; version: string | null; sandbox: string | null };

/** What the review host is given for this request: its block id and the manifest's sandbox. */
async function loadReviewTarget(publishRequestId: string): Promise<ReviewTarget> {
  try {
    const { dbRead } = await import('~/server/db/client');
    const row = await dbRead.appBlockPublishRequest.findUnique({
      where: { id: publishRequestId },
      select: { slug: true, version: true, manifest: true },
    });
    const iframe = (row?.manifest as { iframe?: { sandbox?: unknown } | null } | null)?.iframe;
    return {
      slug: typeof row?.slug === 'string' ? row.slug : null,
      version: typeof row?.version === 'string' ? row.version : null,
      sandbox: iframe && typeof iframe.sandbox === 'string' ? iframe.sandbox : null,
    };
  } catch {
    return { slug: null, version: null, sandbox: null };
  }
}

/**
 * The sandbox the review host applies, from the manifest's declared one: the review clamp, then
 * the `unverified` intersection (`ReviewBlockPreviewHost` → `PageBlockHost`), so the check runs
 * the app under exactly the iframe the moderator's preview uses.
 */
export function reviewHostSandbox(manifestSandbox: string | null | undefined): string {
  return intersectSandbox(clampReviewSandbox(manifestSandbox ?? 'allow-scripts'), 'unverified');
}

export type BootCheckDeps = {
  mode?: ReviewBootCheckMode;
  baseUrl?: string | null;
  fetchImpl?: typeof fetch;
  signalFactory?: (ms: number) => AbortSignal | undefined;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  mintToken?: (host: string) => string;
  loadTarget?: typeof loadReviewTarget;
};

/** Run the check: a fresh entry token per attempt, and one retry when an attempt is unavailable. */
export async function runReviewBootCheck(
  input: { publishRequestId: string; slug?: string; host?: string; url?: string },
  deps: BootCheckDeps = {},
  /** The request, when the caller already read it (saves a second read). */
  loaded?: ReviewTarget
): Promise<BootCheckAttempt> {
  const baseUrl = deps.baseUrl !== undefined ? deps.baseUrl : env.APP_BLOCK_BOOT_CHECK_URL ?? null;
  if (!baseUrl) {
    if (!warnedUnconfigured) {
      warnedUnconfigured = true;
      // eslint-disable-next-line no-console
      console.warn(
        '[review-boot-check] APP_BLOCK_BOOT_CHECK_URL is not set: every boot check reads unavailable'
      );
    }
    return unavailable('unconfigured', 'checker not configured');
  }
  if (!input.host || !input.url) return unavailable('no-target', 'the preview has no host or url');
  const host = input.host;
  const previewUrl = input.url;
  const target = loaded ?? (await (deps.loadTarget ?? loadReviewTarget)(input.publishRequestId));
  const blockId = input.slug ?? target.slug;
  if (!blockId) return unavailable('no-target', 'no slug for the preview');
  const mintToken =
    deps.mintToken ??
    // The HTTP probe's own entry-token user (the system actor), so the check is never
    // attributed to a moderator.
    ((h: string) => signReviewAccessToken({ modUserId: SHARED_REVIEW_PROBE_MOD_USER_ID, host: h }));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  const attempt = async () => {
    // Minted per attempt (bound to this one host): a retry after the pause must not reuse an
    // expiring token.
    const url = withReviewEntryToken(previewUrl, mintToken(host));
    return callBootChecker(
      {
        url,
        blockId,
        // The same synthetic instance id the review host mounts the block with (mintReviewBlockToken).
        blockInstanceId: `page_${input.publishRequestId}`,
        sandbox: reviewHostSandbox(target.sandbox),
        timeoutMs: BLOCK_READY_TIMEOUT_MS,
      },
      { baseUrl, fetchImpl: deps.fetchImpl, signalFactory: deps.signalFactory }
    );
  };

  const first = await attempt();
  // A clean `failed` is a verdict about the app and is never retried; nor is a contract refusal,
  // which the same request would get again.
  if (first.result !== 'unavailable' || first.unavailableReason === 'contract') return first;
  await sleep(BOOT_CHECK_RETRY_DELAY_MS);
  return attempt();
}

/** What the watcher writes once the check settled. */
export type BootCheckDecision = {
  /**
   * `true`: write `preview-live`. `false`: an ENFORCED clean failure, which the watcher records as
   * the app's own build failure (`preview-build-failed`, the build gate), not as a live preview.
   */
  live: boolean;
  bootCheck: ReviewBootCheckRecord;
};

/**
 * 🔴 THE shadow/enforce switch, pure. Only an ENFORCED `failed` stops the preview going live (the
 * watcher then routes it to the author as the app's own failure); shadow always goes live, and
 * `unavailable` goes live in both modes (fail-open).
 *
 * 🔴 KNOWN GAP — MUST BE ADDRESSED BEFORE THE FLAG MOVES TO `enforce`: a `passed` result means a
 * message of type BLOCK_READY was posted during the check, and nothing ties it to a completed
 * SDK handshake. A bundle that posts BLOCK_READY itself, without initialising anything, passes,
 * so under `enforce` an app that never boots would still reach moderators as passed. This
 * change does not alter pass/fail semantics; the check needs a ready signal the bundle cannot
 * fake before it gates anything.
 */
export function decideBootCheckSettle(
  mode: ReviewBootCheckRecordedMode,
  attempt: BootCheckAttempt,
  checkedAt: Date
): BootCheckDecision {
  const bootCheck: ReviewBootCheckRecord = {
    result: attempt.result,
    ms: attempt.ms,
    messagesSeen: attempt.messagesSeen,
    firstError: attempt.firstError,
    checkedAt: checkedAt.toISOString(),
    mode,
  };
  if (mode === 'enforce' && attempt.result === 'failed') return { live: false, bootCheck };
  return { live: true, bootCheck };
}

/**
 * 🔴 THE AUTHOR'S TEXT for an ENFORCED boot-check failure: what the check saw (the first browser
 * error, and which host messages the app sent), stored as the failure's `excerpt`
 * (`buildFailure.excerpt`, cause `app`). AUTHOR ONLY, like a build log's excerpt: every moderator
 * read drops it (`reviewDetailForModerator`, `withoutBuildExcerpt`). Redacted by the same helper
 * as a build-log excerpt (`redactBuildFailureExcerpt`: secret shapes, the platform's hosts and
 * the build sandbox's own details);
 * the entry token was already removed from `firstError` (`sanitizeBootError`).
 */
export function bootCheckFailureExcerpt(
  record: Pick<ReviewBootCheckRecord, 'firstError' | 'messagesSeen'>,
  opts: { hosts?: readonly (string | null | undefined)[] } = {}
): string | undefined {
  const messages = boundedMessages(record.messagesSeen);
  const text = [
    `The app loaded but never sent BLOCK_READY within ${BOOT_CHECK_READY_WINDOW_SECONDS}s.`,
    record.firstError
      ? `First error: ${record.firstError}`
      : 'No console error was reported: check that the app completes the SDK handshake when it loads.',
    messages.length > 0
      ? `Messages the app sent: ${messages.join(', ')}`
      : 'The app sent no messages to the host.',
  ].join('\n');
  return redactBuildFailureExcerpt(text, opts);
}

/** The platform's own service hosts, removed from a stored excerpt (redactBuildFailureExcerpt). */
export function internalHosts(): string[] {
  const hosts: string[] = [];
  for (const raw of [env.FORGEJO_BASE_URL]) {
    try {
      if (raw) hosts.push(new URL(raw).host);
    } catch {
      /* not a URL: nothing to remove */
    }
  }
  return hosts;
}

/** Longest single host message kept in a record or an excerpt (the app chooses the text). */
const MESSAGE_MAX_CHARS = 100;
const boundedMessages = (messages: string[]) =>
  messages
    .filter((m) => m.trim().length > 0)
    .slice(0, 20)
    .map((m) => (m.length > MESSAGE_MAX_CHARS ? `${m.slice(0, MESSAGE_MAX_CHARS - 1)}…` : m));

/** The structured log line of every boot check (`recordBootCheckResult`). */
export const BOOT_CHECK_LOG_NAME = 'app-blocks-review-boot-check';

/**
 * The `KeyValue` key prefix of the durable boot-check records: one row per check, keyed
 * `<prefix>:<publishRequestId>:<checkedAt>` (`bootCheckRecordKey`).
 */
export const BOOT_CHECK_RECORD_KEY_PREFIX = 'app-block-review-boot-check';

export function bootCheckRecordKey(publishRequestId: string, checkedAt: string): string {
  return `${BOOT_CHECK_RECORD_KEY_PREFIX}:${publishRequestId}:${checkedAt}`;
}

/** One boot check as it is logged and kept (`recordBootCheckResult`). */
export type BootCheckEvidence = {
  publishRequestId: string;
  slug: string | null;
  version: string | null;
  sha: string | null;
  mode: ReviewBootCheckRecordedMode;
  result: ReviewBootCheckResult;
  ms: number | null;
  checkedAt: string;
  /** Redacted (`redactBuildFailureExcerpt`). */
  firstError: string | null;
  messagesSeen: string[];
  /** Why an `unavailable` check could not run (the metric's `reason` label), else null. */
  unavailableReason: BootCheckUnavailableReason | null;
};

/**
 * 🔴 THE DURABLE RECORD of one boot check, shadow and enforce, any result. A preview detail's
 * `bootCheck` is replaced by later writers (a rebuild, a teardown, the approve and every
 * production deploy write), so each result is also kept where none of them writes:
 *   - one structured log line (`BOOT_CHECK_LOG_NAME`, fields under `payload`);
 *   - one `KeyValue` row (`bootCheckRecordKey`), written by nothing else.
 * Both hold the request, slug, version, sha, mode, result, ms and the first error REDACTED
 * (`redactBuildFailureExcerpt`), never the preview URL (it carries the entry token) and nothing of
 * a viewer's (the check runs as the system user). Never throws.
 */
export async function recordBootCheckResult(evidence: BootCheckEvidence): Promise<void> {
  logToAxiom({
    name: BOOT_CHECK_LOG_NAME,
    type: 'info',
    message: `review boot check ${evidence.result} (${evidence.mode})`,
    payload: evidence,
  });
  try {
    const { dbWrite } = await import('~/server/db/client');
    const key = bootCheckRecordKey(evidence.publishRequestId, evidence.checkedAt);
    await dbWrite.keyValue.upsert({
      where: { key },
      create: { key, value: evidence },
      update: { value: evidence },
    });
  } catch (err) {
    // The log line above is the other record.
    logToAxiom({
      name: BOOT_CHECK_LOG_NAME,
      type: 'warning',
      message: `could not store the boot-check record: ${
        err instanceof Error ? err.message : String(err)
      }`,
      payload: { publishRequestId: evidence.publishRequestId },
    });
  }
}

/** The evidence of one settled check (redacts `firstError`). */
export function bootCheckEvidence(args: {
  publishRequestId: string;
  sha: string | null;
  target: ReviewTarget;
  bootCheck: ReviewBootCheckRecord;
  unavailableReason: BootCheckUnavailableReason | null;
}): BootCheckEvidence {
  const { bootCheck } = args;
  return {
    publishRequestId: args.publishRequestId,
    slug: args.target.slug,
    version: args.target.version,
    sha: args.sha,
    mode: bootCheck.mode,
    result: bootCheck.result,
    ms: bootCheck.ms,
    checkedAt: bootCheck.checkedAt,
    firstError: bootCheck.firstError
      ? redactBuildFailureExcerpt(bootCheck.firstError, { hosts: internalHosts() }) ?? null
      : null,
    messagesSeen: boundedMessages(bootCheck.messagesSeen),
    unavailableReason: args.unavailableReason,
  };
}

/**
 * The watcher's entry point. `null` when the flag is off: no check runs and the caller writes
 * exactly what it wrote before the check existed. Never throws (a crash reads as unavailable).
 */
export async function evaluateReviewBootCheck(
  input: {
    publishRequestId: string;
    slug?: string;
    host?: string;
    url?: string;
    /** The build being checked (for the durable record). */
    sha?: string;
  },
  deps: BootCheckDeps = {}
): Promise<BootCheckDecision | null> {
  const mode = deps.mode ?? (await readReviewBootCheckMode());
  if (mode === 'off') return null;
  // Read once, for the check and its record. A failed read is retried inside the check, whose
  // crash reads as unavailable below.
  let target: ReviewTarget | undefined;
  try {
    target = await (deps.loadTarget ?? loadReviewTarget)(input.publishRequestId);
  } catch {
    target = undefined;
  }
  let attempt: BootCheckAttempt;
  try {
    attempt = await runReviewBootCheck(input, deps, target);
  } catch (err) {
    attempt = unavailable(
      'crash',
      `check crashed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (attempt.result === 'unavailable') {
    // eslint-disable-next-line no-console
    console.warn(
      `[review-boot-check] unavailable for ${input.publishRequestId} (${mode}): ${attempt.reason}`
    );
  }
  const unavailableReason =
    attempt.result === 'unavailable' ? attempt.unavailableReason ?? 'crash' : null;
  recordReviewBootCheck(mode, attempt.result, unavailableReason ?? 'none');
  const decision = decideBootCheckSettle(mode, attempt, (deps.now ?? (() => new Date()))());
  await recordBootCheckResult(
    bootCheckEvidence({
      publishRequestId: input.publishRequestId,
      sha: input.sha ?? null,
      target: {
        slug: input.slug ?? target?.slug ?? null,
        version: target?.version ?? null,
        sandbox: target?.sandbox ?? null,
      },
      bootCheck: decision.bootCheck,
      unavailableReason,
    })
  );
  return decision;
}

/**
 * Lift the app's boot-check REVIEW HOLD when an ENFORCED check of the active build passes. Nothing
 * else touches it: shadow, `unavailable` and `failed` results return `none`.
 *
 * 🔴 NO NEW HOLD ON A FAILURE. An enforced failure is the app's own build failure under the build
 * gate (`preview-build-failed`, `~/shared/constants/app-review-build-gate`): the request leaves the
 * moderator queue, Approve is refused by the gate, and the author is shown the error. One rule in
 * one place, so the failure places no second record a moderator could override. A pass still
 * clears a hold an earlier version of this code placed. Never throws: a clear that fails is logged
 * at error level.
 *
 * 🔴 ONLY FOR THE BUILD THAT OWNS THE ACTIVE PREVIEW. The caller calls it only after its guarded
 * state write matched the row, and the clear re-checks that ownership in its own transaction (row
 * locked: still pending, still a preview, still this build's sha), so a superseded watcher (an
 * older sha, or a withdrawn earlier request) cannot clear a hold.
 */
export async function syncBootCheckHold(
  publishRequestId: string,
  decision: BootCheckDecision,
  owner: { expectedSha: string }
): Promise<'cleared' | 'stale' | 'none'> {
  const { bootCheck } = decision;
  if (bootCheck.mode !== 'enforce' || bootCheck.result !== 'passed') return 'none';
  try {
    const [{ dbWrite }, holds] = await Promise.all([
      import('~/server/db/client'),
      import('~/server/services/blocks/publish-request-holds.service'),
    ]);
    return await dbWrite.$transaction(async (tx) => {
      // The sha is the callback-validated 40-hex build sha: a safe LIKE literal.
      const owned = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM app_block_publish_requests
        WHERE id = ${publishRequestId} AND status = 'pending'
          AND deploy_state LIKE 'preview-%'
          AND deploy_detail LIKE ${`%"sha":"${owner.expectedSha}"%`}
        FOR UPDATE`;
      if (owned.length === 0) return 'stale' as const;
      const cleared = await holds.clearBootCheckHolds(tx, {
        publishRequestId,
        reason: BOOT_CHECK_HOLD_CLEAR_REASON,
      });
      return cleared > 0 ? ('cleared' as const) : ('none' as const);
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(
      `[review-boot-check] could not clear the boot-check hold for ${publishRequestId}: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
    return 'none';
  }
}
