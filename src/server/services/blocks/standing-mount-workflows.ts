import { redis, REDIS_KEYS } from '~/server/redis/client';

/**
 * The workflows submitted through the bridge under one block token, i.e. by one page load of an
 * app (a token is minted per mount; a refresh mints a new one). A publish without a per-publish
 * confirm may name only these: older outputs of the same viewer and app still publish, but only
 * through the confirm.
 */
type MountToken = { jti: string; exp: number };

const key = (jti: string) => `${REDIS_KEYS.BLOCKS.STANDING_MOUNT_WORKFLOWS}:${jti}` as const;

/** Outlives the token by a margin, so a publish made just before expiry still finds its submit. */
const MARGIN_SECONDS = 600;

/** Best-effort: a lost write only sends that workflow's publish back to the confirm. */
export async function rememberMountWorkflow(token: MountToken, workflowId: string): Promise<void> {
  if (!token.jti || !workflowId) return;
  const ttl = Math.max(60, Math.ceil(token.exp - Date.now() / 1000)) + MARGIN_SECONDS;
  try {
    await redis
      .multi()
      .sAdd(key(token.jti) as never, workflowId)
      .expire(key(token.jti) as never, ttl)
      .exec();
  } catch {
    /* best-effort */
  }
}

/** Fails closed: `true` only when every workflow was submitted under this token. */
export async function allSubmittedOnMount(
  token: { jti: string },
  workflowIds: string[]
): Promise<boolean> {
  if (!token.jti || workflowIds.length === 0) return false;
  try {
    const found = await redis.smIsMember(key(token.jti) as never, workflowIds);
    return (
      Array.isArray(found) &&
      found.length === workflowIds.length &&
      found.every((hit) => Number(hit) === 1)
    );
  } catch {
    return false;
  }
}
