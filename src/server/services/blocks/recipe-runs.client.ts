import { hubBaseUrl } from '@civitai/auth';
import { env } from '~/env/server';
import { hubServiceToken } from '~/server/auth/hub-service-token';
import { logToAxiom, safeError } from '~/server/logging/client';
import { outboundFetch } from '~/server/utils/fetch-timeout';

/**
 * The recipe runner's calls to data.civitai.com's recipe-runs app: runs and verdicts, written as
 * portable data through the platform's internal route. Contract: portable-data
 * `docs/contracts/platform-wire.md` § 7.
 *
 * The runner authenticates as its own service client (RECIPE_RUNNER_DATA_CLIENT_ID/_SECRET), never
 * as the runner's sign-in client: the platform accepts only the client named as the runs writer.
 */

export const RECIPE_RUNS_RESOURCE = 'https://data.civitai.com';
const FN_PREFIX = 'urn:data.civitai.com:recipe-runs/functions/';
const CALL_TIMEOUT_MS = 10_000;

export type RecipeRunStatus =
  | 'requested'
  | 'submitting'
  | 'unknown'
  | 'submitted'
  | 'settled'
  | 'failed'
  | 'refunded';

/** The runner's three functions and their inputs (§ 7.2). The operator's are not the runner's to call. */
export type RecipeRunsCall =
  | {
      fn: 'run-request';
      input: {
        ref: string;
        pipe: string;
        report: string;
        recipe?: { urn: string; digest: string };
        callerUid: number;
        ownerUid: number;
      };
    }
  | {
      fn: 'run-update';
      input: {
        run: string;
        status: Exclude<RecipeRunStatus, 'requested'>;
        workflowId?: string;
        buzz?: number;
        durationMs?: number;
        error?: string;
      };
    }
  | {
      fn: 'verdict-post';
      input: {
        run: string;
        outcome: 'visible' | 'hidden' | 'removed';
        priority: 'low' | 'normal' | 'high';
        evidence: string[];
        severeClass?: boolean;
        supersedes?: string;
        expiresAt?: string;
      };
    };

/**
 * What the runner does with a reply. `written` and `unchanged` are success. `conflict` is a 409: the
 * platform already holds a different answer, so read back and never resend. `retry` is a 5xx, a 200
 * that is not the success shape, or no answer. `refused` is any other status (in practice a 4xx): a
 * bug or a misconfigured client, not worth retrying.
 */
export type RecipeRunsResult =
  | { kind: 'written' | 'unchanged'; urn: string; record: Record<string, unknown> }
  | { kind: 'conflict' | 'refused' | 'retry'; status: number; code: string | null }
  | { kind: 'skipped' };

export function classifyRecipeRunsReply(status: number, body: unknown): RecipeRunsResult {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  if (status === 200 && b.ok === true && typeof b.urn === 'string') {
    const record = (b.record && typeof b.record === 'object' ? b.record : {}) as Record<
      string,
      unknown
    >;
    return { kind: b.unchanged === true ? 'unchanged' : 'written', urn: b.urn, record };
  }
  const code = typeof b.code === 'string' ? b.code : null;
  if (status === 409) return { kind: 'conflict', status, code };
  // A 200 that is not the success shape is the platform misbehaving: retryable, like a 5xx.
  if (status >= 500 || status === 200) return { kind: 'retry', status, code };
  return { kind: 'refused', status, code };
}

function runnerDataConfig() {
  const { RECIPE_RUNS_URL, RECIPE_RUNNER_DATA_CLIENT_ID, RECIPE_RUNNER_DATA_CLIENT_SECRET } = env;
  if (!RECIPE_RUNS_URL || !RECIPE_RUNNER_DATA_CLIENT_ID || !RECIPE_RUNNER_DATA_CLIENT_SECRET)
    return null;
  if (!hubBaseUrl()) return null;
  return {
    url: RECIPE_RUNS_URL,
    clientId: RECIPE_RUNNER_DATA_CLIENT_ID,
    clientSecret: RECIPE_RUNNER_DATA_CLIENT_SECRET,
  };
}

export const isRecipeRunsConfigured = () => runnerDataConfig() !== null;

let warnedUnconfigured = false;

/**
 * One call to the recipe-runs app. Unconfigured, it calls nothing and answers `skipped`, logging that
 * once per process; there is no fallback client. Never throws: no answer is `retry`.
 */
export async function callRecipeRuns(call: RecipeRunsCall): Promise<RecipeRunsResult> {
  const config = runnerDataConfig();
  if (!config) {
    if (!warnedUnconfigured) {
      warnedUnconfigured = true;
      void logToAxiom({
        name: 'recipe-runs',
        type: 'warning',
        message:
          'recipe-runs calls skipped: RECIPE_RUNS_URL, the runner data client or AUTH_JWT_ISSUER is not set',
      });
    }
    return { kind: 'skipped' };
  }

  const body = JSON.stringify({ fn: `${FN_PREFIX}${call.fn}@1`, input: call.input });
  const send = (token: string) =>
    outboundFetch(config.url, {
      timeoutMs: CALL_TIMEOUT_MS,
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body,
    });

  let res: Response;
  try {
    res = await hubServiceToken(RECIPE_RUNS_RESOURCE, config).call(send);
  } catch (e) {
    void logToAxiom({
      name: 'recipe-runs',
      type: 'error',
      message: 'recipe-runs call failed',
      fn: call.fn,
      error: safeError(e),
    });
    return { kind: 'retry', status: 0, code: null };
  }
  let reply: unknown = null;
  try {
    reply = await res.json();
  } catch {
    reply = null;
  }
  const result = classifyRecipeRunsReply(res.status, reply);
  if (result.kind === 'refused' || result.kind === 'retry') {
    void logToAxiom({
      name: 'recipe-runs',
      type: 'error',
      message: 'recipe-runs call refused',
      fn: call.fn,
      status: result.status,
      code: result.code,
    });
  }
  return result;
}
