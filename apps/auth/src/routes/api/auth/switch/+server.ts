import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { canSwitch, rollDeviceCookie, touchAccount } from '$lib/server/auth/device';
import { mintUserSession, setSessionCookie } from '$lib/server/auth/session';
import { getOrProduceSessionUser } from '$lib/server/auth/session-producer';
import { readUserId } from '$lib/server/auth/request';
import { sessions } from '$lib/server/auth/registry';
import { trackImpersonation } from '$lib/server/auth/mod-activity';
import { logToAxiom } from '$lib/server/axiom';

// POST /api/auth/switch — DEVICE-LEVEL account switch. Authorized by BOTH (a) an ACTIVE session
// (locals.user — you can only switch while signed in) AND (b) BOTH the active account and the target being linked to
// THIS browser's device set and fresh (<30d). Mints a fresh civ-token for the target. The hub SETS the `.civitai.com` cookie
// itself (+ rolls the device cookie) for same-site spokes using the browser client directly, AND returns the
// token so the main app's cross-site `.red` proxy can set its own. Never trusts a client-held credential and
// never a User-to-User DB link. A target that's not linked / has aged out → 403 → re-login. See cutover doc (E).
export const POST: RequestHandler = async ({ request, cookies, locals }) => {
  if (!locals.user) error(401, 'active session required');
  const deviceId = locals.deviceId;
  if (!deviceId) error(401, 'no device');

  const userId = await readUserId(request);

  const principal = locals.impersonatedBy ?? locals.user.id;
  if (!(await canSwitch(deviceId, principal, userId))) error(403, 'account not linked or expired');

  const user = await getOrProduceSessionUser(userId);
  if (!user) error(404, 'no such user');
  if (user.bannedAt || user.deletedAt) error(403, 'account is not active');

  // Switching out of an impersonation ends it, as exit does: cut what it minted first, and fail loudly
  // rather than leave those credentials live.
  const moderatorId = locals.impersonatedBy;
  if (moderatorId != null) {
    try {
      await sessions.invalidateImpersonationsBy(moderatorId);
    } catch (err) {
      void logToAxiom({
        type: 'error',
        name: 'impersonation-switch-cut-failed',
        message: String(err),
        moderatorId,
      });
      error(503, 'could not end the impersonation; try again');
    }
  }

  const token = await mintUserSession(user, { parent: locals.session, clearImpersonation: true });
  if (moderatorId != null) await trackImpersonation(moderatorId, locals.user.id, 'off');
  await touchAccount(deviceId, userId); // slide the 30-day idle clock
  setSessionCookie(cookies, token); // direct browser-client path: hub lands the cookie itself
  rollDeviceCookie(cookies, deviceId); // keep the device cookie alive in lockstep with its redis set
  return json({ token, userId });
};
