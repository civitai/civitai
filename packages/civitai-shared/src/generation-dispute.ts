import { isProhibitedBlockedReason } from './orchestrator-blocked-reason';
import { ORCHESTRATOR_RETENTION_DAYS } from './orchestrator-retention';

/**
 * Disputing a generation block from the generator, and the moderators' queue for it. Every policy
 * number and list lives here, so an answer from the product owner is a one-line change.
 */

/** The policy's window: six months from the request. */
const GENERATION_DISPUTE_POLICY_DAYS = 183;

/**
 * How long after a request was made it can still be disputed: the policy's six months, capped by how
 * long the orchestrator keeps the request, since a dispute needs the request to rule on.
 */
export const GENERATION_DISPUTE_WINDOW_DAYS = Math.min(
  GENERATION_DISPUTE_POLICY_DAYS,
  ORCHESTRATOR_RETENTION_DAYS
);

/** How long a moderator's revocation of a user's disputes lasts. */
export const GENERATION_DISPUTE_REVOKE_DAYS = 30;

/**
 * The most Buzz one overturn may refund without the large-refund permission, or null for no cap. Above
 * it, an overturn by a moderator without that permission is refused and the dispute stays Pending; it
 * never closes without its refund.
 */
export const GENERATION_DISPUTE_REFUND_CAP_BUZZ: number | null = null;

/** The most requests one dispute-state read may ask about (a page of the generator's queue). */
export const GENERATION_DISPUTE_STATE_MAX_IDS = 100;

/** The longest note a user may add to a dispute. */
export const GENERATION_DISPUTE_NOTE_MAX = 500;

/**
 * The block reasons a dispute may cover: those decided by the output's rating, so a moderator's new
 * rating can lift them. Raw orchestrator codes and the generator's derived ones (`BlobData`). Anything
 * else is not disputable: child-safety codes, `tos`, `membershipRequired` (not about the rating),
 * `pendingRating` (not final), and any code added later.
 */
export const DISPUTABLE_BLOCKED_REASONS: ReadonlySet<string> = new Set([
  'MatureContent',
  'NsfwLevel',
  'NSFWLevel',
  'siteRestricted',
  'canUpgrade',
  'nsfwCapped',
  'privateGen',
]);

export const isDisputableBlockedReason = (code: string | null | undefined): boolean =>
  !!code && DISPUTABLE_BLOCKED_REASONS.has(code);

/**
 * The outputs of one request a dispute would cover, or why none: a request with ANY child-safety
 * block is never disputable (its review is the child-safety path's, and a refund would cover it too).
 */
export function disputableOutputs<
  T extends { id: string; blockedReason: string | null | undefined }
>(
  outputs: readonly T[]
): { ok: true; outputs: T[] } | { ok: false; reason: 'childSafety' | 'nothingDisputable' } {
  if (outputs.some((o) => isProhibitedBlockedReason(o.blockedReason)))
    return { ok: false, reason: 'childSafety' };
  const disputable = outputs.filter((o) => isDisputableBlockedReason(o.blockedReason));
  return disputable.length
    ? { ok: true, outputs: disputable }
    : { ok: false, reason: 'nothingDisputable' };
}

/**
 * What a dispute of a request with these block reasons would be: the filing rule (window, then
 * `disputableOutputs`), for callers that hold only the reasons.
 */
export function disputeOutcome(
  createdAt: Date | string,
  blockedReasons: readonly string[],
  now: Date = new Date()
): 'disputable' | 'childSafety' | 'nothingDisputable' | 'windowClosed' {
  if (!withinDisputeWindow(createdAt, now)) return 'windowClosed';
  const covered = disputableOutputs(
    blockedReasons.map((blockedReason, i) => ({ id: String(i), blockedReason }))
  );
  return covered.ok ? 'disputable' : covered.reason;
}

/** Whether a request made at `createdAt` is still inside the dispute window at `now`. */
export const withinDisputeWindow = (createdAt: Date | string, now: Date = new Date()): boolean => {
  const made = new Date(createdAt).getTime();
  return (
    Number.isFinite(made) && now.getTime() - made <= GENERATION_DISPUTE_WINDOW_DAYS * 86_400_000
  );
};

/** `User.meta.generationDisputes`: a moderator's revocation, which lapses on its own. */
export type GenerationDisputeRevocation = {
  revokedUntil: string;
  revokedById: number;
  revokedAt: string;
};

/** The revocation in force on a user's `meta` at `now`, or null. The one check both apps read. */
export function generationDisputeRevocation(
  meta: unknown,
  now: Date = new Date()
): GenerationDisputeRevocation | null {
  const r = (meta as { generationDisputes?: Partial<GenerationDisputeRevocation> } | null)
    ?.generationDisputes;
  if (!r || typeof r.revokedUntil !== 'string') return null;
  const until = new Date(r.revokedUntil).getTime();
  return Number.isFinite(until) && until > now.getTime()
    ? (r as GenerationDisputeRevocation)
    : null;
}

export const isGenerationDisputeRevoked = (meta: unknown, now?: Date): boolean =>
  !!generationDisputeRevocation(meta, now);

export const GENERATION_DISPUTE_STATUSES = [
  'Pending',
  'Resolving',
  'Upheld',
  'Overturned',
  'Expired',
] as const;
export type GenerationDisputeStatus = (typeof GENERATION_DISPUTE_STATUSES)[number];

/** Per account, the Buzz an overturn gave back, as the ledger showed it afterwards. */
export type GenerationDisputeRefund = Record<string, number>;

/** One disputed output as it stood at filing (for display only). */
export type GenerationDisputeOutput = {
  id: string;
  blockedReason: string;
  nsfwLevel: string | null;
  /** The level an overturn in progress (or its released draft) sets; written by Mods Studio's claim. */
  overturnLevel?: string | null;
};
