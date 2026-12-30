import type { NextApiRequest, NextApiResponse } from 'next';
import { TRPCError } from '@trpc/server';
import { bearerTokenFromHeader } from '~/server/auth/bearer-token';
import { relayCivBotMcp } from '~/server/services/assistant/civbot-mcp';
import { civBotDevBearer } from '~/server/services/assistant/civbot-token';
import { AuthedEndpoint } from '~/server/utils/endpoint-helpers';
import { claimRateLimitAttempt } from '~/server/utils/rate-limit-bucket';
import { getRequestDomainColor } from '~/server/utils/server-domain';
import { TokenScope } from '~/shared/constants/token-scope.constants';

// A chat turn makes a handful of MCP requests; these leave room for long sessions and many tabs.
const RATE_LIMITS = [
  { limit: 240, period: 60 },
  { limit: 4_000, period: 3_600 },
];

const DEV_BEARER = Symbol('civbot dev bearer');
type CivBotRequest = NextApiRequest & { [DEV_BEARER]?: string };

export const config = { api: { bodyParser: { sizeLimit: '4mb' }, responseLimit: false } };

const relay = AuthedEndpoint(
  async (req, res, user) => {
    // The user must be the token's (or, with the dev key, the session's): the relay acts with it.
    const token =
      bearerTokenFromHeader(req.headers.authorization) ?? (req as CivBotRequest)[DEV_BEARER];
    if (!token) return res.status(401).json({ error: 'Unauthorized' });
    try {
      const record = await claimRateLimitAttempt({
        rules: RATE_LIMITS,
        keyName: 'civbot:mcp',
        user,
        req,
      });
      await record();
    } catch (error) {
      if (!(error instanceof TRPCError) || error.code !== 'TOO_MANY_REQUESTS') throw error;
      return res.status(429).json({ error: error.message });
    }
    await relayCivBotMcp(req, res, {
      user,
      token,
      domain: getRequestDomainColor(req) ?? 'blue',
    });
  },
  ['GET', 'POST', 'DELETE'],
  { scope: { scope: TokenScope.AIServicesWrite } }
);

/**
 * CivBot's orchestrator MCP endpoint (`relayCivBotMcp`), on the caller's own bearer token: its
 * generations get the generator's prompt checks and this site's content rules. In development the
 * chat may hold the dev key (`civBotDevToken`), which names no local user: the user is then the
 * request's own session, and the key still goes to the orchestrator.
 */
export default function civBotMcp(req: NextApiRequest, res: NextApiResponse) {
  const devBearer = civBotDevBearer(req.headers.authorization);
  if (devBearer) {
    delete req.headers.authorization;
    (req as CivBotRequest)[DEV_BEARER] = devBearer;
  }
  return relay(req, res);
}
