import { EXTERNAL_CLASSIFIER_REWRITES } from '@civitai/mod-utils/prompt-audit/lists';
import { env } from '~/env/server';
import { backoffDelay } from '~/utils/backoff';
import { abortableSleep } from '~/utils/errorHandling';
import { withFetchTimeout } from '~/server/utils/fetch-timeout';
import { logToAxiom } from '~/server/logging/client';
import { probeModerationCacheRepeat } from '~/server/integrations/moderation-cache-probe';
import { probeShadowModel } from '~/server/integrations/moderation-shadow-probe';
import {
  deriveModerationVerdict,
  type RawClassifierResult,
} from '~/server/integrations/moderation-verdict-policy';
import {
  type ModerationVerdict,
  policyDigest,
  readCachedVerdict,
  writeCachedVerdict,
} from '~/server/integrations/moderation-verdict-cache';
import {
  clampExternalModerationSource,
  isAbortDeadlineError,
  observeExternalModeration,
  recordExternalModerationRetry,
  recordExternalModerationSkipped,
  type ExternalModerationRetryReason,
  type ExternalModerationSource,
} from '~/server/prom/external-moderation.metrics';
import { setActiveSpanAttributes, withSpan } from '~/server/utils/otel-helpers';

/**
 * The classifier model, named ONCE.
 *
 * 🔴 It is both sent in the request body and folded into the verdict cache's policy digest. Two
 * spellings would let a cache key claim a policy the request did not actually use, which is the
 * one way a policy-digested key can still serve a stale verdict.
 */
const MODERATION_MODEL = 'omni-moderation-latest';

const falsePositiveTriggers = Object.entries(EXTERNAL_CLASSIFIER_REWRITES).map(([k, v]) => ({
  regex: new RegExp(`\\b${k}\\b`, 'gi'),
  replacement: v,
}));
function removeFalsePositiveTriggers(prompt: string) {
  for (const trigger of falsePositiveTriggers) {
    prompt = prompt.replace(trigger.regex, trigger.replacement);
  }
  return prompt;
}

/**
 * Call the external prompt classifier.
 *
 * 🔴 THE RETURN TYPE WAS WIDENED FROM `{ flagged: false }` TO `boolean` (`ModerationVerdict`), and
 * that was a latent BUG, not a loosening. This function returns `flagged: true` whenever the
 * classifier flags — the literal `false` only ever type-checked because `results[0].flagged` comes
 * off an untyped `res.json()`, so `any` flowed straight past the annotation. Any consumer TS had
 * narrowed to "never flagged" was being told something false about a moderation gate.
 *
 * `source` is OBSERVABILITY ONLY — it selects the `source` label on
 * `civitai_app_external_moderation_duration_seconds` and changes nothing about the request, the
 * deadline or the verdict. It is optional and defaults to `other` so an undeclared caller can never
 * inflate the `generate` population; see `external-moderation.metrics.ts` for what each value means.
 */
async function moderatePrompt(
  prompt: string,
  source: ExternalModerationSource = 'other'
): Promise<ModerationVerdict> {
  // Clamp once, here, so every instrument below shares one bounded value.
  //
  // 🔴 NOT because callers build these options by spread — none do, and that rationale was fiction;
  // it is corrected in full at `~/server/prom/external-moderation.metrics`. The real reason is that
  // `moderatePrompt` is EXPORTED, so this argument is reachable from callers `tsc` does not
  // constrain: a value already widened to `string` (a cast, a `JSON.parse`), and the test tree,
  // which `tsconfig.json` excludes. An unbounded label value on a hot-path histogram is a
  // cardinality incident — prom-client retains every distinct label set in the Node heap until the
  // metric is reset, independently in every scraped pod — and it arrives with a green suite and no
  // error anywhere.
  const metricSource = clampExternalModerationSource(source);

  const config = externalModerationConfig();

  if (!config) {
    // Counted, not observed on the histogram: no request is issued, so this is not a latency
    // sample. Recorded before the span opens — a deployment with the integration switched off
    // should pay nothing beyond a counter increment.
    recordExternalModerationSkipped(metricSource);
    return { flagged: false, categories: [] };
  }
  const { endpoint, token } = config;

  const preparedPrompt = removeFalsePositiveTriggers(prompt);

  // Dark measurement: would a verdict cache have avoided this call? Off by default, fire-and-forget,
  // reads nothing back — the request below is issued either way. Placed HERE, on `preparedPrompt`
  // rather than on `prompt`, because that is the exact string the classifier receives, so the digest
  // matches what a real cache would key on. `removeFalsePositiveTriggers` is many-to-one, so probing
  // the raw prompt instead would count two requests that produce an identical classifier call as
  // distinct and UNDERSTATE the repeat rate.
  //
  // It also runs BEFORE the outcome is known, so it claims a window slot even for a call that then
  // fails. A real cache would store only successful verdicts, so this overstates the hit rate by
  // exactly the non-`ok` share — measured at ~0.01% in production, i.e. immaterial, but stated
  // rather than assumed. That is the SAME DIRECTION as the coalescing effect documented on the
  // `SET NX` in the probe module: both make the reported hit rate optimistic.
  //
  // ⚠️ That does NOT make the result "an upper bound", which is what this comment said for two
  // commits. The probe also differs from a real cache on a SECOND axis — its TTL never extends on
  // a hit — which points the other way, so the direction depends on which design you are comparing
  // against. The three cases are enumerated on the `SET NX` note in the probe module; read them
  // there rather than carrying a direction away from here.
  probeModerationCacheRepeat(metricSource, preparedPrompt);

  // Read-through verdict cache. OFF unless BOTH EXTERNAL_MODERATION_CACHE_NAMESPACE names an
  // allowlisted deployment AND EXTERNAL_MODERATION_CACHE_TTL_SECONDS is positive.
  //
  // 🔴 PLACED AFTER THE PROBE ON PURPOSE. The probe measures how often this exact string RECURS, and
  // that is a property of the traffic, not of whether we happened to answer from cache. Returning
  // before it would make the probe count only cache misses and silently understate the very rate it
  // exists to report — so if the probe is ever re-armed alongside the cache, the two measure
  // different things and both stay honest.
  //
  // 🔴 THE POLICY DIGEST IS COMPUTED FROM THE SAME VALUES THE VERDICT IS DERIVED FROM BELOW, and
  // the model literal is shared with the request body via MODERATION_MODEL rather than written
  // twice — two spellings of the model would let the key claim a policy the request did not use.
  const policy = policyDigest(
    MODERATION_MODEL,
    env.EXTERNAL_MODERATION_THRESHOLD,
    env.EXTERNAL_MODERATION_CATEGORIES
  );
  const cached = await readCachedVerdict(metricSource, preparedPrompt, policy);
  if (cached) {
    // No histogram observation and no span: this call did not happen. Recording it would drag down
    // the p50 of the one instrument that measures what a classifier call costs. The cache counter
    // already recorded the hit.
    return cached;
  }

  // Wall-clock timing of the whole classifier call — the interval the generation submission actually
  // parks on. Started before the span so the observation cannot be biased by span setup, and read
  // exactly once per exit path below (resolve XOR throw), never in a `finally`, which could not see
  // the outcome the label needs.
  const start = performance.now();
  const elapsedSeconds = () => (performance.now() - start) / 1000;

  return await withSpan(
    'moderation:external-prompt',
    { 'moderation.source': metricSource },
    async () => {
      let retried: ExternalModerationRetryReason | null = null;
      try {
        // Hard timeout via AbortSignal. Node's undici `fetch` has NO request timeout by
        // default (~300s headers/body), so a slow/hanging moderation gateway would park
        // this await — and since it runs inline on every generation submission
        // (`generateFromGraph` → `auditPromptServer`), that parks the whole tRPC request
        // off-CPU for minutes (observed ~194s api-primary tail during a moderation 503/504
        // wave). Abort → throws → `auditPromptServer` refuses that one submit with a
        // retry-able 503 (it fails CLOSED on a classifier error), so a slow gateway costs a
        // bounded wait and a refusal, never an unmoderated submit.
        // One deadline for every attempt, so a retry never extends the wait.
        const deadline = AbortSignal.timeout(env.EXTERNAL_MODERATION_TIMEOUT_MS);
        const send = (signal: AbortSignal) =>
          fetch(endpoint, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({
              input: preparedPrompt,
              model: MODERATION_MODEL,
            }),
            signal,
          });
        // An attempt that may still be resent is cut at EXTERNAL_MODERATION_ATTEMPT_TIMEOUT_MS, so a
        // stalled request leaves room for a resend inside the same budget. The last attempt runs on
        // whatever the shared deadline has left, so a call that times out every time ends exactly
        // where it would with no resends.
        const maxTimeoutResends = env.EXTERNAL_MODERATION_RETRIES;
        const attemptSignal = (timeoutResends: number) =>
          timeoutResends < maxTimeoutResends
            ? withFetchTimeout(env.EXTERNAL_MODERATION_ATTEMPT_TIMEOUT_MS, deadline) ?? deadline
            : deadline;
        // A 2xx body is read inside the attempt, because its signal also governs the body read: a
        // body that stalls past its attempt's mark is a timeout of that attempt like any other.
        const readOk = async (r: Response) => (r.ok ? await r.json() : undefined);
        let res: Response;
        let payload: { results: RawClassifierResult[] } | undefined;
        for (let timeoutResends = 0; ; timeoutResends++) {
          const attempt = attemptSignal(timeoutResends);
          try {
            res = await send(attempt);
            payload = await readOk(res);
            break;
          } catch (e) {
            // Only an attempt's own timer earns a resend: not the shared deadline (which the last
            // attempt runs on), a fetch failure, or any other error.
            if (deadline.aborted || !attempt.aborted || !isAbortDeadlineError(e)) throw e;
            retried = 'timeout';
          }
        }
        // A provider 5xx is usually transient; 4xx and fetch failures are not retried. The 5xx
        // resend happens only if no timeout resend already did.
        if (res.status >= 500 && !retried) {
          retried = 'server_error';
          await res.body?.cancel().catch(() => undefined);
          // Cut short by the deadline, after which the resend rejects on the aborted signal.
          await abortableSleep(backoffDelay(0, { baseMs: 100, jitterMs: 200 }), deadline);
          res = await send(deadline);
          payload = await readOk(res);
        }
        if (!res.ok || !payload) {
          let message = `External moderation failed: ${res.status} ${res.statusText}`;
          try {
            const body = await res.text();
            message += `\n${body}`;
          } catch (err) {}
          throw new Error(message);
        }

        const { results } = payload;
        const { flagged, categories } = deriveModerationVerdict(
          results[0],
          env.EXTERNAL_MODERATION_THRESHOLD,
          env.EXTERNAL_MODERATION_CATEGORIES
        );

        recordOutcome(metricSource, 'ok', elapsedSeconds());
        if (retried) logRetry(metricSource, retried, 'ok');
        // Store ONLY here, on the `ok` path. A failure must cost a retry every time — see the
        // module header on why caching one transient error would be TTL-long under-moderation.
        // Fire-and-forget: nothing waits on the write.
        writeCachedVerdict(preparedPrompt, policy, { flagged, categories });

        // Dark shadow comparison: would a CHEAPER model have returned the same verdict? Off by
        // default, fire-and-forget, and the verdict of record is never affected — this call reads
        // nothing back.
        //
        // 🔴 PLACED HERE, ON THE `ok` PATH AND AFTER `recordOutcome`, FOR THREE REASONS. (1) It needs
        // the incumbent's verdict to compare against, which does not exist earlier. (2) After the
        // histogram observation, so a second in-flight request can never be attributed to the
        // instrument that measures what ONE classifier call costs. (3) On `ok` only — a live call
        // that failed has no verdict to compare, and shadowing it would spend a billable request to
        // learn nothing.
        //
        // 🔴 It is NOT placed above the cache read. A cache hit returns before this point, so the
        // shadow rate is measured over classifier calls that actually happened — which is the
        // population the model decision is about. If the cache is ever armed alongside this, the
        // denominator narrows but stays honest.
        probeShadowModel(metricSource, preparedPrompt, { flagged });
        return { flagged, categories };
      } catch (e) {
        // Exactly one observation per call — here on the throw path, XOR on the resolve path above.
        // A fired `AbortSignal.timeout` is its own outcome: it costs a full deadline of wall time
        // and calls for a different fix than a gateway that rejects immediately.
        recordOutcome(
          metricSource,
          isAbortDeadlineError(e) ? 'timeout' : 'error',
          elapsedSeconds()
        );
        if (retried) logRetry(metricSource, retried, 'failed');
        throw e;
      }
    }
  );
}

function logRetry(
  source: ExternalModerationSource,
  reason: ExternalModerationRetryReason,
  result: 'ok' | 'failed'
) {
  recordExternalModerationRetry(source, reason, result);
  void logToAxiom({
    type: 'info',
    name: 'external-moderation-retry',
    source,
    reason,
    outcome: result === 'ok' ? 'retried-ok' : 'retried-failed',
  });
}

/**
 * Record the histogram observation and stamp the same outcome on the active span, so a trace and the
 * metric can never disagree about how one call settled. Called from INSIDE the `withSpan` callback,
 * where `moderation:external-prompt` is the active span — outside it the attribute would land on the
 * caller's span instead.
 */
function recordOutcome(
  source: ExternalModerationSource,
  outcome: 'ok' | 'error' | 'timeout',
  durationSeconds: number
) {
  observeExternalModeration(source, outcome, durationSeconds);
  setActiveSpanAttributes({ 'moderation.outcome': outcome });
}

/**
 * The classifier's endpoint and token, or `null` when either is missing and `moderatePrompt` answers
 * not-flagged without a request. Read into a value so a fetch inside a callback keeps the narrowing.
 */
function externalModerationConfig(): { endpoint: string; token: string } | null {
  const endpoint = env.EXTERNAL_MODERATION_ENDPOINT;
  const token = env.EXTERNAL_MODERATION_TOKEN;
  return endpoint && token ? { endpoint, token } : null;
}

/** Whether `moderatePrompt` calls the classifier at all; when false it answers not-flagged. */
export function isExternalModerationConfigured(): boolean {
  return externalModerationConfig() !== null;
}

export const extModeration = {
  moderatePrompt,
};
