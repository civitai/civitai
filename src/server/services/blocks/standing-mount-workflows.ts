/**
 * The workflows submitted on one page load, recorded by the submit procedures whether the host
 * bridge or the app's own REST call (`/api/v1/blocks/workflows/submit`) reached them. A page's
 * token is re-minted before each expiry and on each consent change, and each of those carries the
 * same signed `mountId`, so the record is keyed on it; a token without one (not a run-page token)
 * falls back to its own `jti`. A publish without a per-publish confirm may name only these: older
 * outputs of the same viewer and app still publish, but only through the confirm.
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

/** The viewer and app a record belongs to; a load id names a record only within them. */
type MountOwner = { userId: number; appBlockId: string };

const key = (token: { jti: string; mountId?: string }, owner: MountOwner) =>
  `${REDIS_KEYS.BLOCKS.STANDING_MOUNT_WORKFLOWS}:${
    token.mountId ? `m:${owner.userId}:${owner.appBlockId}:${token.mountId}` : token.jti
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

/** What a submit records its workflow under: the submitting token's ids and the workflow's age. */
export function mountTokenFor(
  claims: { jti: string; mountId?: string; iat: number; exp: number },
  workflowCreatedAt: string | undefined
): MountToken {
  const { jti, mountId, iat, exp } = claims;
  return { jti, mountId, iat, exp, workflowCreatedAt };
}

/** Best-effort: a lost write only sends that workflow's publish back to the confirm. */
export async function rememberMountWorkflow(
  token: MountToken,
  workflowId: string,
  owner: MountOwner
): Promise<void> {
  if (!token.jti || !workflowId || !createdUnderToken(token)) return;
  const ttl = token.mountId
    ? MOUNT_TTL_SECONDS
    : Math.max(60, Math.ceil(token.exp - Date.now() / 1000)) + MARGIN_SECONDS;
  try {
    await redis
      .multi()
      .sAdd(key(token, owner) as never, workflowId)
      .expire(key(token, owner) as never, ttl)
      .exec();
  } catch {
    /* best-effort */
  }
}

/** Fails closed: `true` only when every workflow was submitted on this load (or this token). */
export async function allSubmittedOnMount(
  token: { jti: string; mountId?: string },
  workflowIds: string[],
  owner: MountOwner
): Promise<boolean> {
  if (!token.jti || workflowIds.length === 0) return false;
  try {
    const found = await redis.smIsMember(key(token, owner) as never, workflowIds);
    return (
      Array.isArray(found) &&
      found.length === workflowIds.length &&
      found.every((hit) => Number(hit) === 1)
    );
  } catch {
    return false;
  }
}
