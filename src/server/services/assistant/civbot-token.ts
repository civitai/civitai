import { mintAppToken } from '@civitai/auth';
import { env } from '~/env/server';
import { bearerTokenFromHeader } from '~/server/auth/bearer-token';
import { dbWrite } from '~/server/db/client';
import { simpleBuzzLimitToBudgets } from '~/server/schema/api-key.schema';
import { oauthScopeBitsFor } from '~/server/services/blocks/block-oauth-scope';
import { writeOauthConsent } from '~/server/services/blocks/oauth-consent-write';
import { CIVBOT_DAILY_BUZZ_CAP, CIVBOT_SCOPES } from '~/shared/constants/civbot.constants';

export interface CivBotToken {
  token: string;
  expiresAt: string;
}

const scope = () => oauthScopeBitsFor([...CIVBOT_SCOPES]);

/**
 * Records that the user turned CivBot on: their consent for CivBot's OAuth client, with a daily Buzz
 * cap. Only the user's own click may call this, never a token refresh, so revoking CivBot under
 * connected apps stays revoked. A consent that already covers the scopes is left alone.
 */
export async function enableCivBot(userId: number, clientId: string): Promise<void> {
  const wanted = scope();
  // primary: decides whether the write below is needed, so it must see the latest consent.
  const existing = await dbWrite.oauthConsent.findUnique({
    where: { userId_clientId: { userId, clientId } },
    select: { scope: true },
  });
  if (existing && (existing.scope & wanted) === wanted) return;
  await writeOauthConsent({
    userId,
    clientId,
    scope: (existing?.scope ?? 0n) | wanted,
    buzzLimit: simpleBuzzLimitToBudgets({ limit: CIVBOT_DAILY_BUZZ_CAP, period: 'day' }),
  });
}

/** A chat token for the user, or `null` until they have turned CivBot on (the hub refuses without consent). */
export async function mintCivBotToken(
  userId: number,
  clientId: string
): Promise<CivBotToken | null> {
  const wanted = scope();
  // primary: a consent the user just revoked must stop the next mint, not one replica lag later.
  const consent = await dbWrite.oauthConsent.findUnique({
    where: { userId_clientId: { userId, clientId } },
    select: { scope: true },
  });
  if (!consent || (consent.scope & wanted) !== wanted) return null;
  const minted = await mintAppToken({ userId, clientId, scope: wanted, impersonatedBy: null });
  return { token: minted.accessToken, expiresAt: minted.expiresAt };
}

/**
 * Development only: a key to answer with in place of a minted token, so the chat on a local site,
 * whose seeded users no production service knows, can reach the production orchestrator.
 */
export function civBotDevToken(): CivBotToken | null {
  if (process.env.NODE_ENV !== 'development' || !env.CIVBOT_DEV_TOKEN) return null;
  return { token: env.CIVBOT_DEV_TOKEN, expiresAt: new Date(Date.now() + 3_600_000).toISOString() };
}

/** The dev key (`civBotDevToken`) when a request's `Authorization` header carries it, or null. */
export function civBotDevBearer(authorization: unknown): string | null {
  const dev = civBotDevToken();
  return dev && bearerTokenFromHeader(authorization) === dev.token ? dev.token : null;
}
