import type { NextApiRequest, NextApiResponse } from 'next';
import { isSystemAccountMeta } from '@civitai/auth';
import { authenticateRequestBearer } from '~/server/auth/api-key-auth-throttle';
import { bearerTokenFromHeader, type BearerTokenOptions } from '~/server/auth/bearer-token';
import { logToAxiom } from '~/server/logging/client';
import { getTrustedClientIp } from '~/server/utils/client-ip';
import { checkFixedWindow } from '~/server/utils/public-api-rate-limit';
import {
  appRateLimitMeta,
  type AppRateLimitId,
  sendAppRateLimited,
} from '~/server/utils/app-rate-limit';

// The admission both offline-grant mints (recipe runner, delegate agent) share, so a change to who
// may mint reaches both.

type Session = NonNullable<Awaited<ReturnType<typeof authenticateRequestBearer>>>;
export type OfflineMintUser = NonNullable<Session['user']>;

interface FixedWindow {
  max: number;
  windowSeconds: number;
}

export interface OfflineMintRefusals {
  refuse(status: number, reason: string, ids?: Record<string, unknown>, error?: string): void;
  rateLimited(id: AppRateLimitId, retryAfterSeconds: number): void;
}

export function offlineMintRefusals(
  res: NextApiResponse,
  logName: string,
  defaultError: string
): OfflineMintRefusals {
  const logRefused = (reason: string, ids: Record<string, unknown> = {}) =>
    logToAxiom({ name: logName, type: 'info', payload: { outcome: 'refused', reason, ...ids } });
  return {
    refuse: (status, reason, ids = {}, error = defaultError) => {
      logRefused(reason, ids);
      res.status(status).json({ error, reason });
    },
    rateLimited: (id, retryAfterSeconds) => {
      logRefused('rate_limited');
      sendAppRateLimited(res, appRateLimitMeta(id, retryAfterSeconds), 'Rate limit exceeded', {
        reason: 'rate_limited',
      });
    },
  };
}

export interface OfflineMintAdmission {
  /** Rate-limit key prefix; also names the mint in `rateLimitIds`. */
  keyPrefix: string;
  /** The exact token scope the mint accepts; any other OAuth token is refused. */
  tokenScope: Session['tokenScope'];
  sessionOptions: BearerTokenOptions;
  /** checkFixedWindow, not claimRateLimitAttempt: keyed on an address and a client, never exempting moderators. */
  limits: { perIp: FixedWindow; perClient: FixedWindow; perUser: FixedWindow };
  rateLimitIds: { ip: AppRateLimitId; mint: AppRateLimitId };
  appBlocksOn(user: OfflineMintUser, req: NextApiRequest): boolean;
  offlineGrantOn(): Promise<boolean>;
}

export interface AdmittedOfflineMint {
  session: Session;
  user: OfflineMintUser;
  clientId: string;
  ids: { userId: number; clientId: string };
}

/**
 * Bearer, per-address limit, exact-scope OAuth session, per-client and per-user limits, then the
 * user and flag refusals. Returns null once it has answered the request.
 */
export async function admitOfflineMint(
  req: NextApiRequest,
  refusals: OfflineMintRefusals,
  opts: OfflineMintAdmission
): Promise<AdmittedOfflineMint | null> {
  const refuse = (...args: Parameters<OfflineMintRefusals['refuse']>) => {
    refusals.refuse(...args);
    return null;
  };
  const rateLimited = (...args: Parameters<OfflineMintRefusals['rateLimited']>) => {
    refusals.rateLimited(...args);
    return null;
  };
  const bearer = bearerTokenFromHeader(req.headers.authorization);
  if (!bearer) return refuse(401, 'no_bearer', {}, 'Unauthorized');

  const { perIp, perClient, perUser } = opts.limits;
  const ipWindow = await checkFixedWindow(
    `${opts.keyPrefix}-ip:${getTrustedClientIp(req) ?? 'unknown'}`,
    perIp.max,
    perIp.windowSeconds,
    { failOpen: false }
  );
  if (!ipWindow.allowed) {
    return rateLimited(opts.rateLimitIds.ip, ipWindow.retryAfterSeconds);
  }

  const session = await authenticateRequestBearer(req, bearer, opts.sessionOptions);
  // Checked before the per-client limits, so another token cannot draw on them.
  if (
    !session ||
    session.subject.type !== 'oauth' ||
    !session.user ||
    session.tokenScope !== opts.tokenScope
  ) {
    return refuse(401, 'credential', {}, 'Unauthorized');
  }
  const user = session.user;
  const clientId = session.subject.id;
  const ids = { userId: user.id, clientId };

  const clientWindow = await checkFixedWindow(
    `${opts.keyPrefix}:${clientId}`,
    perClient.max,
    perClient.windowSeconds,
    { failOpen: false }
  );
  const userWindow = clientWindow.allowed
    ? await checkFixedWindow(
        `${opts.keyPrefix}:${clientId}:${user.id}`,
        perUser.max,
        perUser.windowSeconds,
        { failOpen: false }
      )
    : clientWindow;
  if (!userWindow.allowed) {
    return rateLimited(opts.rateLimitIds.mint, userWindow.retryAfterSeconds);
  }

  if (isSystemAccountMeta(user.meta)) return refuse(403, 'system_account', ids);
  if (user.bannedAt || user.muted) return refuse(403, 'user_restricted', ids);
  if (!opts.appBlocksOn(user, req)) return refuse(403, 'apps_flag', ids);
  if (!(await opts.offlineGrantOn())) return refuse(403, 'offline_flag', ids);

  return { session, user, clientId, ids };
}
