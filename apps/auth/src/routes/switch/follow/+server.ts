import { decodeJwt } from 'jose';
import {
  familyId,
  hostDeviceCookieName,
  hostSessionCookieName,
  parseCookieHeader,
} from '@civitai/auth';
import type { RequestEvent, RequestHandler } from '@sveltejs/kit';
import { completeSwitch } from '$lib/server/auth/account-switch';
import { wasSignedOutSince } from '$lib/server/auth/device';
import { sessions } from '$lib/server/auth/registry';
import { canHoldSession } from '$lib/server/auth/session';
import { getOrProduceSessionUser } from '$lib/server/auth/session-producer';
import { nullOrMismatch, SessionUserMismatchError } from '$lib/server/auth/session-user-check';
import {
  consumeFollowTicket,
  followReturnUrl,
  type FollowTicket,
} from '$lib/server/auth/switch-follow';
import { logToAxiom } from '$lib/server/axiom';

// GET /switch/follow?t=<ticket>&returnUrl=<url> — the browser's one visit after an account switch on civitai.com.
// Moves the hub's own session to the account the ticket names. Every outcome, followed or not, redirects back.
export const GET: RequestHandler = async (event) => {
  const { url } = event;
  const back = followReturnUrl(url.searchParams.get('returnUrl'));
  const outcome = await follow(event, url.searchParams.get('t'));
  void logToAxiom({ type: 'info', name: 'switch-follow', outcome });
  return new Response(null, {
    status: 303,
    headers: { location: back, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
  });
};

async function follow(event: RequestEvent, ticket: string | null): Promise<string> {
  const { locals, request } = event;
  if (!ticket) return 'no-ticket';
  let record: FollowTicket | null;
  try {
    record = await consumeFollowTicket(ticket);
  } catch {
    return 'store-error';
  }
  if (!record) return 'no-ticket';

  if (!locals.user || !locals.session) return 'no-session';
  // Only the session and device id this browser sent in the hub's own cookies count, not ones the hooks
  // carried over from the shared slot on this request.
  const sent = parseCookieHeader(request.headers.get('cookie') ?? '');
  if (jtiOf(sent[hostSessionCookieName()]) !== locals.session.jti) return 'not-host-session';
  const deviceId = sent[hostDeviceCookieName()];
  const viewingAs = locals.impersonatedBy != null;
  const bound =
    (deviceId != null && deviceId === record.deviceId) ||
    (!viewingAs && familyId(locals.session) === record.familyId);
  if (!bound) return 'not-bound';
  if (locals.user.id === record.userId && !viewingAs) return 'same-account';

  const user = await getOrProduceSessionUser(record.userId).catch(nullOrMismatch);
  if (user instanceof SessionUserMismatchError) return 'lookup-failed';
  if (!canHoldSession(user)) return 'inactive';
  if (await wasSignedOutSince(record.userId, record.issuedAt)) return 'signed-out';
  const parent = {
    sub: String(record.userId),
    jti: record.jti,
    ...(record.sid ? { sid: record.sid } : {}),
    ...(record.iat0 != null ? { iat0: record.iat0 } : {}),
    signedAt: record.issuedAt,
  };
  try {
    if (await sessions.isRevoked(parent)) return 'parent-revoked';
  } catch {
    return 'store-error';
  }

  try {
    const result = await completeSwitch(event, user, record.userId, parent, deviceId, true);
    return result.ok ? 'followed' : result.reason;
  } catch {
    return 'mint-refused';
  }
}

function jtiOf(token: string | undefined): string | undefined {
  if (!token) return undefined;
  try {
    return decodeJwt(token).jti;
  } catch {
    return undefined;
  }
}
