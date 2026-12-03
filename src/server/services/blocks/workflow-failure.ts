import type { Workflow } from '@civitai/orchestration-client';
import { safeQuoteReason } from './pass-through-quote-failure';

/**
 * Why a block workflow ended without succeeding, as the `error` / `errorCode` pair an
 * app receives on the snapshot from submit and from every poll.
 *
 * WHERE THE ORCHESTRATOR PUTS A STEP'S MESSAGE. On the step's `output`, per step type:
 *   - `output.message` (`videoGen`, beside `externalTOSViolation: true` for a provider
 *     content refusal);
 *   - `output.errors: string[]` (`imageGen`, `convertImage`, audio generation).
 * The orchestrator writes only messages meant for the caller there: the provider's own
 * message or its fixed no-provider sentence.
 *
 * 🔴 STEP `metadata` IS NOT READ. A failed step's `metadata.error` can hold the worker's
 * raw error (an exception message or an upstream response body), so it never reaches an
 * app, even through `safeQuoteReason`.
 *
 * A step's `jobs` are not serialized by the orchestrator API, so `jobs[].reason` is read
 * only as a fallback for a response that still carries them.
 */

/**
 * The codes a failed or expired workflow's snapshot carries. Additive and opaque, like
 * every `errorCode`: an app branches on the ones it knows.
 */
export type WorkflowFailureErrorCode =
  | 'no_provider'
  | 'content_refused'
  | 'timed_out'
  | 'step_failed';

/** The `error` when no message the orchestrator gave is safe to show. */
const GENERIC_WORKFLOW_FAILURE_MESSAGE = 'The generation failed on Civitai (no reason was given)';

type FailedStep = NonNullable<Workflow['steps']>[number];

/** What the classification reads: the orchestrator's structured signals, then its text. */
type FailureFacts = {
  workflowStatus: string;
  stepStatus: string | undefined;
  contentRefused: boolean;
  messages: readonly string[];
};

/**
 * 🔴 THE ONE TABLE. Rows are tried in order; the first that matches names the code, and
 * no row matching means `step_failed`. Structured signals come first; a text row is
 * anchored on a fixed sentence the orchestrator writes itself, never on provider text.
 */
const WORKFLOW_FAILURE_CODE_RULES: ReadonlyArray<{
  code: Exclude<WorkflowFailureErrorCode, 'step_failed'>;
  matches: (facts: FailureFacts) => boolean;
}> = [
  // A provider refused the content (`output.externalTOSViolation`).
  { code: 'content_refused', matches: (f) => f.contentRefused },
  // The workflow or its failing step ran out of time.
  {
    code: 'timed_out',
    matches: (f) => f.workflowStatus === 'expired' || f.stepStatus === 'expired',
  },
  // The orchestrator found no worker able to take the job: capacity or a resource
  // nobody can load. Retrying later can succeed.
  {
    code: 'no_provider',
    matches: (f) => f.messages.some((m) => /^No provider supports this job\b/.test(m)),
  },
];

const UNSUCCESSFUL_STEP_STATUSES: ReadonlySet<string> = new Set(['failed', 'expired', 'canceled']);
/** Workflow statuses that get an `error`. A cancel is the caller's own doing. */
const FAILED_WORKFLOW_STATUSES: ReadonlySet<string> = new Set(['failed', 'expired']);

/** Every message the orchestrator put on a step, raw, in the order listed above. */
function stepFailureMessages(step: FailedStep): string[] {
  const s = step as {
    output?: { errors?: unknown; message?: unknown } | null;
    jobs?: Array<{ reason?: unknown }> | null;
  };
  const raw: unknown[] = [];
  if (Array.isArray(s.output?.errors)) raw.push(...s.output.errors);
  raw.push(s.output?.message);
  for (const job of s.jobs ?? []) raw.push(job?.reason);
  const messages = raw.filter((m): m is string => typeof m === 'string').map((m) => m.trim());
  return Array.from(new Set(messages.filter(Boolean)));
}

/** The first of a step's messages that is plain prose (`safeQuoteReason`), else `undefined`. */
function firstSafeMessage(messages: readonly string[]): string | undefined {
  for (const message of messages) {
    const safe = safeQuoteReason(message, '');
    if (safe !== undefined) return safe;
  }
  return undefined;
}

/** A step's own `error` on a `kind:'workflow'` snapshot: set only when it did not succeed. */
export function stepFailureReason(step: FailedStep): string | undefined {
  if (!UNSUCCESSFUL_STEP_STATUSES.has(step.status)) return undefined;
  return firstSafeMessage(stepFailureMessages(step));
}

/**
 * The `error` / `errorCode` for a workflow that failed or expired, `null` for any other
 * status. The step reported is the first failed or expired step that gave a message,
 * else the first failed or expired step.
 */
export function workflowFailure(
  workflow: Pick<Workflow, 'status' | 'steps'>
): { error: string; errorCode: WorkflowFailureErrorCode } | null {
  if (!FAILED_WORKFLOW_STATUSES.has(workflow.status)) return null;
  const failed = (workflow.steps ?? [])
    .filter((step) => FAILED_WORKFLOW_STATUSES.has(step.status))
    .map((step) => ({ step, messages: stepFailureMessages(step) }));
  const chosen = failed.find((f) => f.messages.length > 0) ?? failed[0];
  const output = (chosen?.step as { output?: { externalTOSViolation?: unknown } | null })?.output;
  const facts: FailureFacts = {
    workflowStatus: workflow.status,
    stepStatus: chosen?.step.status,
    contentRefused: output?.externalTOSViolation === true,
    messages: chosen?.messages ?? [],
  };
  const errorCode =
    WORKFLOW_FAILURE_CODE_RULES.find((rule) => rule.matches(facts))?.code ?? 'step_failed';
  return {
    error: firstSafeMessage(facts.messages) ?? GENERIC_WORKFLOW_FAILURE_MESSAGE,
    errorCode,
  };
}
