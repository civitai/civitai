/**
 * How long the orchestrator keeps a generation request and its outputs (confirmed by the generation
 * owner, December 2026). After it, nothing of the request can be shown, re-rated or refunded.
 */
export const ORCHESTRATOR_RETENTION_DAYS = 30;

const DAY_MS = 86_400_000;

/** When a request made at `createdAt` leaves the orchestrator. */
export const orchestratorExpiresAt = (createdAt: Date | string): Date =>
  new Date(new Date(createdAt).getTime() + ORCHESTRATOR_RETENTION_DAYS * DAY_MS);
