/** Where a moderator signs in to the orchestrator as themselves, coming back to `returnTo`. */
export const ORCHESTRATOR_SIGN_IN_PATH = '/api/auth/orchestrator/authorize';

export const signInPath = (returnTo: string) =>
  `${ORCHESTRATOR_SIGN_IN_PATH}?returnTo=${encodeURIComponent(returnTo)}`;

/** The `code` an endpoint answers with (status 401) when the moderator has no orchestrator sign-in. */
export const ORCHESTRATOR_SIGN_IN_REQUIRED = 'orchestrator-sign-in-required';

/** Whether a `fetchJson` rejection is that answer. */
export const isOrchestratorSignInRequired = (e: unknown): boolean =>
  (e as { body?: { code?: unknown } } | null)?.body?.code === ORCHESTRATOR_SIGN_IN_REQUIRED;
