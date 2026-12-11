import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { switchToLinkedAccount } from '$lib/server/auth/account-switch';
import { readUserId } from '$lib/server/auth/request';

// POST /api/auth/switch — DEVICE-LEVEL account switch. Authorized by BOTH (a) an ACTIVE session
// (locals.user — you can only switch while signed in) AND (b) the membership rule in switchToLinkedAccount.
// Mints a fresh civ-token for the target. The hub SETS the `.civitai.com` cookie itself (+ rolls the device
// cookie) for same-site spokes using the browser client directly, AND returns the token so the main app's
// cross-site `.red` proxy can set its own. Never trusts a client-held credential and never a User-to-User DB
// link. A target that's not linked / has aged out → 403 → re-login. See cutover doc (E).
export const POST: RequestHandler = async (event) => {
  const { request, locals } = event;
  if (!locals.user) error(401, 'active session required');
  const deviceId = locals.deviceId;
  if (!deviceId) error(401, 'no device');

  const userId = await readUserId(request);

  const result = await switchToLinkedAccount(event, deviceId, userId);
  if (!result.ok) error(result.status, SWITCH_ERRORS[result.reason]);
  return json({ token: result.token, userId: result.userId });
};

const SWITCH_ERRORS = {
  'not-linked': 'account not linked or expired',
  'no-user': 'no such user',
  inactive: 'account is not active',
  'view-as-not-ended': 'could not end the impersonation; try again',
} as const;
