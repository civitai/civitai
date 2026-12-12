/**
 * The workflows CREATED through the bridge on one page load. A page's token is re-minted every
 * ~13 minutes and on each consent change, and each of those carries the same signed `mountId`,
 * so the record is keyed on it; a token without one (not a run-page token) falls back to its own
 * `jti`. A publish without a per-publish confirm may name only these: older outputs of the same
 * viewer and app still publish, but only through the confirm.
 */
import { redis, REDIS_KEYS } from '~/server/redis/client';

type MountToken = {
  jti: string;
  mountId?: string;
  iat: number;
  exp: number;
  /** The orchestrator's createdAt for the submitted workflow. */
  workflowCreatedAt?: string | Date | null;
};

const key = (token: { jti: string; mountId?: string }) =>
  `${REDIS_KEYS.BLOCKS.STANDING_MOUNT_WORKFLOWS}:${
    token.mountId ? `m:${token.mountId}` : token.jti
  }` as const;

/** Outlives the token by a margin, so a publish made just before expiry still finds its submit. */
const MARGIN_SECONDS = 600;
/** A page load's record outlives its tokens: the page stays open across many re-mints. */
const MOUNT_TTL_SECONDS = 12 * 60 * 60;

/** An ISO timestamp ending in `Z` or an explicit offset. */
const HAS_ZONE = /(?:Z|[+-]\d{2}:?\d{2})$/i;

/** Clock skew allowed between the token's issue time and the orchestrator's createdAt. */
const SKEW_SECONDS = 5;

/**
 * Only a workflow created after this token was issued. A submit can return an EXISTING workflow
 * (an idempotency key dedupes to an earlier one), and that one belongs to an earlier load.
 * A missing or unreadable createdAt records nothing.
 */
function createdUnderToken(token: MountToken): boolean {
  const at = token.workflowCreatedAt;
  if (at == null) return false;
  // A string without a zone would be read as server-local time, so it records nothing.
  if (typeof at === 'string' && !HAS_ZONE.test(at)) return false;
  const created = new Date(at).getTime();
  return Number.isFinite(created) && created / 1000 >= token.iat - SKEW_SECONDS;
}

/** Best-effort: a lost write only sends that workflow's publish back to the confirm. */
export async function rememberMountWorkflow(token: MountToken, workflowId: string): Promise<void> {
  if (!token.jti || !workflowId || !createdUnderToken(token)) return;
  const ttl = token.mountId
    ? MOUNT_TTL_SECONDS
    : Math.max(60, Math.ceil(token.exp - Date.now() / 1000)) + MARGIN_SECONDS;
  try {
    await redis
      .multi()
      .sAdd(key(token) as never, workflowId)
      .expire(key(token) as never, ttl)
      .exec();
  } catch {
    /* best-effort */
  }
}

/** Fails closed: `true` only when every workflow was submitted under this token. */
export async function allSubmittedOnMount(
  token: { jti: string; mountId?: string },
  workflowIds: string[]
): Promise<boolean> {
  if (!token.jti || workflowIds.length === 0) return false;
  try {
    const found = await redis.smIsMember(key(token) as never, workflowIds);
    return (
      Array.isArray(found) &&
      found.length === workflowIds.length &&
      found.every((hit) => Number(hit) === 1)
    );
  } catch {
    return false;
  }
}
