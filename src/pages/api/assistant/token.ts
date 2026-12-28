import { env } from '~/env/server';
import { refuseWhileImpersonating } from '~/server/auth/refuse-while-impersonating';
import { logToAxiom, safeError } from '~/server/logging/client';
import {
  civBotDevToken,
  enableCivBot,
  mintCivBotToken,
} from '~/server/services/assistant/civbot-token';
import { isCivBotEnabled } from '~/server/services/assistant/civbot-settings';
import { getFeatureFlagsAsync } from '~/server/services/feature-flags.service';
import { AuthedEndpoint } from '~/server/utils/endpoint-helpers';
import { requireFullScopeSession } from '~/server/utils/require-full-scope-session';

/**
 * CivBot's OAuth access tokens: GET mints one, or answers 403 `consent_required` until CivBot is turned
 * on; POST turns it on (the user's click) and then mints. Only POST writes consent, so a token refresh
 * cannot re-grant what the user revoked, and it must be JSON so a cross-origin form cannot send it.
 */
export default AuthedEndpoint(
  async (req, res, user, session) => {
    if (!requireFullScopeSession(req, res)) return;
    if (refuseWhileImpersonating(session, res)) return;
    if (!(await getFeatureFlagsAsync({ user, req })).assistant)
      return res.status(404).json({ error: 'CivBot is not available' });
    // The brake: moderators keep CivBot so they can test it while it is off for everyone else.
    if (!user.isModerator && !(await isCivBotEnabled()))
      return res.status(503).json({ error: 'CivBot is off right now', code: 'civbot_off' });
    if (req.method === 'POST' && !req.headers['content-type']?.startsWith('application/json'))
      return res.status(415).json({ error: 'Expected a JSON request' });

    res.setHeader('Cache-Control', 'no-store');
    const dev = civBotDevToken();
    if (dev) return res.json(dev);

    const clientId = env.CIVBOT_OAUTH_CLIENT_ID;
    if (!clientId) return res.status(503).json({ error: 'CivBot is not set up here' });
    try {
      if (req.method === 'POST') await enableCivBot(user.id, clientId);
      const minted = await mintCivBotToken(user.id, clientId);
      if (!minted)
        return res
          .status(403)
          .json({ error: 'Turn on CivBot to continue', code: 'consent_required' });
      return res.json(minted);
    } catch (err) {
      logToAxiom({
        type: 'civbot.token.failed',
        message: `CivBot token mint failed for user ${user.id}`,
        error: safeError(err),
      });
      return res.status(503).json({ error: 'Could not start CivBot right now' });
    }
  },
  ['GET', 'POST']
);
