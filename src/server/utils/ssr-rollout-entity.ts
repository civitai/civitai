import type { Session } from '~/types/session';

/** Anonymous requests spread over this many entities, so a percentage rollout splits them too. */
export const ANONYMOUS_ROLLOUT_BUCKETS = 64;

/**
 * The Flipt entity a per-request SSR rollout is evaluated for: the signed-in user's id, or one of
 * ANONYMOUS_ROLLOUT_BUCKETS anonymous buckets picked at random per request (an anonymous visitor has
 * no stable id, and a single anonymous entity would put every one of them in the same arm). Every SSR
 * rollout flag reads its entity here, so they bucket the same way.
 */
export function ssrRolloutEntityId(
  session: Pick<Session, 'user'> | null | undefined,
  random: () => number = Math.random
): string {
  return session?.user
    ? String(session.user.id)
    : `anonymous-${Math.floor(random() * ANONYMOUS_ROLLOUT_BUCKETS)}`;
}
