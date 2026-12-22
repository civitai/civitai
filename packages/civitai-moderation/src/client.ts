import { signRequest } from '@civitai/shared/request-signing';
import {
  MOD_ACTION,
  abuseReportInput,
  blocklistAddInput,
  blocklistEditResponse,
  blocklistRemoveInput,
  type BlocklistAddInput,
  type BlocklistEditResult,
  type BlocklistRemoveInput,
  caseDefinitionsInput,
  caseIntakeInput,
  casePartyActionInput,
  casePartyViewInput,
  caseDetailInput,
  type CaseDetailInput,
  caseActInput,
  type CaseActInput,
  caseTickInput,
  type CaseIntakeInput,
  type CasePartyActionInput,
  type CasePartyViewInput,
  feedbackTriageInput,
  imageModerateInput,
  imageModerateResponse,
  imageTagModerateInput,
  imageTagModerateResponse,
  relabelBuildBatchInput,
  v3LabHashPurgeInput,
  type AbuseReportInput,
  type FeedbackTriageInput,
  type ImageModerateInput,
  type ImageModerateResult,
  type ImageTagModerateInput,
  type ImageTagModerateResult,
  type ModActionName,
  type RelabelBuildBatchInput,
  ACTOR_SIGNATURE_HEADERS,
} from './schema';

export type ModeratorClientConfig = {
  /** Base URL of the moderator spoke app, e.g. `https://moderator.civitai.com`. Falls back to
   * `process.env.MODERATOR_APP_URL`. */
  endpoint?: string;
  /** Credential for the `/api/mod/*` ingress. 🔴 PASS THIS EXPLICITLY. The spoke accepts only
   * `MOD_INBOUND_TOKEN`; `WEBHOOK_TOKEN` was dropped from its accepted set, so the
   * `process.env.WEBHOOK_TOKEN` fallback below now yields a credential the server REFUSES (401).
   * The fallback is kept only so an existing caller does not change shape on this commit — it is
   * not a working default, and a new integrator should not rely on it. */
  token?: string;
  /** Signs every request (`@civitai/shared/request-signing`, ACTOR_SIGNATURE_HEADERS), which the spoke
   *  requires on ACTOR_ACTIONS, caseDetail and caseAct. Only the main app holds it. */
  actorSigningKey?: string;
  /** Override fetch (tests / non-global-fetch runtimes). */
  fetch?: typeof fetch;
  /** Per-request timeout in ms. Default 15s. */
  timeoutMs?: number;
  /** Called once per request failure, from the single `call()` choke point — wire to your logger. */
  onFailure?: (failure: { action: string; status?: number; message: string }) => void;
};

export class ModeratorClientError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    /** A refused takedown form's problems by field id: fixed strings, none quoting the submission. */
    readonly fieldErrors?: Record<string, string>,
    /** The moderator app worded this refusal for the person filing. */
    readonly isPublic = false
  ) {
    super(message);
    this.name = 'ModeratorClientError';
  }
}

/**
 * Build a client for the moderator spoke's `/api/mod/*` actions. The spoke OWNS these mutations; the main
 * app calls this to delegate them. Deliberately does NOT retry: moderator mutations aren't idempotent (a
 * retry would double-write DeleteTOS rows / notifications / blocklist entries), so a failure surfaces to
 * the caller to decide.
 */
export function createModeratorClient(config: ModeratorClientConfig = {}) {
  const doFetch = config.fetch ?? fetch;

  async function post(
    path: string,
    action: string,
    body: unknown,
    { timeoutMs = config.timeoutMs ?? 15_000 }: { timeoutMs?: number } = {}
  ): Promise<unknown> {
    const endpoint = (config.endpoint ?? process.env.MODERATOR_APP_URL ?? '').replace(/\/$/, '');
    const token = config.token ?? process.env.WEBHOOK_TOKEN;
    try {
      // Signed as the string fetch sends; both encode it as UTF-8.
      const payload = JSON.stringify(body);
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        authorization: `Bearer ${token ?? ''}`,
      };
      const key = config.actorSigningKey?.trim();
      if (key) {
        const timestamp = String(Math.floor(Date.now() / 1000));
        headers[ACTOR_SIGNATURE_HEADERS.timestamp] = timestamp;
        headers[ACTOR_SIGNATURE_HEADERS.signature] = signRequest(key, {
          method: 'POST',
          path,
          timestamp,
          body: payload,
        });
      }
      const res = await doFetch(`${endpoint}${path}`, {
        method: 'POST',
        headers,
        body: payload,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        // SvelteKit `error(status, message)` responds with `{"message": "..."}` — surface that clean
        // message when present (so a 4xx like a conflicting verdict reads well), else the raw body.
        let detail = text;
        let fieldErrors: Record<string, string> | undefined;
        let isPublic = false;
        try {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed.message === 'string') detail = parsed.message;
          if (parsed && typeof parsed.fieldErrors === 'object' && parsed.fieldErrors !== null)
            fieldErrors = parsed.fieldErrors;
          if (parsed && parsed.public === true) isPublic = true;
        } catch {
          // not JSON — keep the raw text
        }
        throw new ModeratorClientError(
          detail || `moderator action "${action}" failed: ${res.status}`,
          res.status,
          fieldErrors,
          isPublic
        );
      }
      return await res.json().catch(() => ({}));
    } catch (e) {
      const err =
        e instanceof ModeratorClientError
          ? e
          : new ModeratorClientError(
              `moderator action "${action}" failed: ${(e as Error).message}`
            );
      config.onFailure?.({ action, status: err.status, message: err.message });
      throw err;
    }
  }

  const call = (action: ModActionName, body: unknown, opts?: { timeoutMs?: number }) =>
    post(`/api/mod/${action}`, action, body, opts);

  /** Public intake is on a person's request path, so it fails fast rather than hold the page. */
  const CASE_TIMEOUT_MS = 5_000;

  return {
    call,
    /** The enabled takedown request definitions, for the public /requests pages. */
    caseDefinitions: (): Promise<unknown> =>
      call(MOD_ACTION.caseDefinitions, caseDefinitionsInput.parse({}), {
        timeoutMs: CASE_TIMEOUT_MS,
      }),
    /** File one public takedown request. Idempotent on `submissionId`. */
    caseIntake: (input: CaseIntakeInput): Promise<unknown> =>
      call(MOD_ACTION.caseIntake, caseIntakeInput.parse(input), { timeoutMs: CASE_TIMEOUT_MS }),
    /** A party's own view of its case, through its link token. */
    casePartyView: (input: CasePartyViewInput): Promise<unknown> =>
      call(MOD_ACTION.casePartyView, casePartyViewInput.parse(input), {
        timeoutMs: CASE_TIMEOUT_MS,
      }),
    /** One case for the moderator `userId` names. Not a mod action: it has its own path and credential. */
    caseDetail: (input: CaseDetailInput): Promise<unknown> =>
      post('/api/cases/detail', 'case-detail', caseDetailInput.parse(input)),
    /** Decide or reopen one case as the moderator `userId` names. Its own path and credential, like caseDetail. */
    caseAct: (input: CaseActInput): Promise<unknown> =>
      post('/api/cases/act', 'case-act', caseActInput.parse(input)),
    /** A party's public action on its case (a counter-notice, say), through its link token. */
    casePartyAction: (input: CasePartyActionInput): Promise<unknown> =>
      call(MOD_ACTION.casePartyAction, casePartyActionInput.parse(input), {
        timeoutMs: CASE_TIMEOUT_MS,
      }),
    /** Clear the V3 Lab's kept upload hashes past their year. */
    v3LabHashPurge: (): Promise<unknown> =>
      call(MOD_ACTION.v3LabHashPurge, v3LabHashPurgeInput.parse({})),
    /** Evaluate every open case's clocks and alert on the thresholds crossed. */
    caseTick: (): Promise<unknown> =>
      call(MOD_ACTION.caseTick, caseTickInput.parse({}), { timeoutMs: 2 * 60_000 }),
    /** Set one feedback report's triage status as the moderator queue does. Not retried. */
    feedbackTriage: (input: FeedbackTriageInput): Promise<unknown> =>
      call(MOD_ACTION.feedbackTriage, feedbackTriageInput.parse(input)),
    /** Add entries to one blocklist as the `/blocklists` page does. Not retried; a refusal throws. */
    blocklistAdd: async (input: BlocklistAddInput): Promise<BlocklistEditResult> =>
      blocklistEditResponse.parse(
        await call(MOD_ACTION.blocklistAdd, blocklistAddInput.parse(input))
      ).result,
    /** Remove entries from one blocklist as the `/blocklists` page does. Not retried; a refusal throws. */
    blocklistRemove: async (input: BlocklistRemoveInput): Promise<BlocklistEditResult> =>
      blocklistEditResponse.parse(
        await call(MOD_ACTION.blocklistRemove, blocklistRemoveInput.parse(input))
      ).result,
    /** Block or unblock one or more images. Validates the payload locally before the network call. */
    imageModerate: async (input: ImageModerateInput): Promise<ImageModerateResult> =>
      imageModerateResponse.parse(
        await call(MOD_ACTION.imageModerate, imageModerateInput.parse(input))
      ).result,
    /** Write back a Paladin consensus on one flagged tag (Knights). Not retried; an answer it cannot read throws. */
    imageTagModerate: async (input: ImageTagModerateInput): Promise<ImageTagModerateResult> =>
      imageTagModerateResponse.parse(
        await call(MOD_ACTION.imageTagModerate, imageTagModerateInput.parse(input))
      ).result,
    /**
     * File one run of an automated abuse detector on the moderation board.
     *
     * `.parse` rather than a hand-rolled body, and that is the point of having a method here at all:
     * the receiving table carries CHECK constraints whose violation aborts the transaction and loses
     * the WHOLE run, so a malformed finding must be refused on the producer's side of the wire — a
     * thrown ZodError names the offending field, where a 400 from the spoke names only the request.
     * A producer that reaches for `call(MOD_ACTION.abuseReport, …)` directly skips that.
     *
     * Write-only, like the endpoint behind it: this stores what a detector found and grants nothing.
     * It cannot mute, exclude or ban, and adding a method here can never make it able to.
     */
    abuseReport: (input: AbuseReportInput): Promise<unknown> =>
      call(MOD_ACTION.abuseReport, abuseReportInput.parse(input)),
    /**
     * Build the day's removal-label relabel batch, which takes far longer than the default timeout.
     * An abort here does not stop the spoke, so it can record a failure for a run that completed;
     * this timeout avoids that only if the ingress in between allows as long.
     */
    relabelBuildBatch: (input: RelabelBuildBatchInput): Promise<unknown> =>
      call(MOD_ACTION.relabelBuildBatch, relabelBuildBatchInput.parse(input), {
        timeoutMs: 5 * 60_000,
      }),
  };
}

export type ModeratorClient = ReturnType<typeof createModeratorClient>;
