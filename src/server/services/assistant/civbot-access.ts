import type { NextApiRequest } from 'next';
import { isCivBotEnabled } from '~/server/services/assistant/civbot-settings';
import { getFeatureFlagsAsync } from '~/server/services/feature-flags.service';
import type { SessionUser } from '~/types/session';

export type CivBotAccessRefusal = { status: 404 | 503; error: string; code?: 'civbot_off' };

/**
 * Whether this user may use CivBot now: the `civbot` flag, and the brake, which moderators pass so
 * they can test CivBot while it is off for everyone else. `user.isModerator` must be the account's own.
 */
export async function civBotAccessRefusal({
  user,
  req,
}: {
  user: SessionUser;
  req: NextApiRequest;
}): Promise<CivBotAccessRefusal | null> {
  if (!(await getFeatureFlagsAsync({ user, req })).assistant)
    return { status: 404, error: 'CivBot is not available' };
  if (!user.isModerator && !(await isCivBotEnabled()))
    return { status: 503, error: 'CivBot is off right now', code: 'civbot_off' };
  return null;
}
