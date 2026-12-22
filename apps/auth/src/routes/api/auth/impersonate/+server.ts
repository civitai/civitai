import { json, error } from '@sveltejs/kit';
import { dev } from '$app/environment';
import type { RequestHandler } from './$types';
import { mintUserSession } from '$lib/server/auth/session';
import { getOrProduceSessionUser } from '$lib/server/auth/session-producer';
import { orUnavailable } from '$lib/server/auth/session-user-check';
import { readUserId } from '$lib/server/auth/request';
import { trackImpersonation } from '$lib/server/auth/mod-activity';
import { isSystemAccountUser } from '$lib/server/auth/users';

// POST /api/auth/impersonate — moderator impersonation. The hub owns the WHOLE flow: the authorization gate, the
// mint (stamped `impersonatedBy = the moderator`), and the ModActivity audit. Callers (the main app's same-origin
// proxy) set the returned token as their own cookie; the hub's own session stays the moderator's. Does NOT touch
// the device account-set (impersonation is not a linked account). See cutover doc (F).
//
// Gate mirrors the main app's `impersonation` feature flag: dev → any moderator (availability ['mod']); prod → a
// moderator who ALSO carries the granted `impersonation` permission (availability ['granted']). That permission
// lives in the produced session user's `permissions` (computed from SYSTEM.PERMISSIONS), so isModerator alone is
// NOT sufficient in prod — exactly the user's requirement.
export const POST: RequestHandler = async ({ request, locals }) => {
  const mod = locals.user;
  if (!mod) error(401, 'unauthorized');
  // In an impersonation session `locals.user` is the target, not the moderator.
  if (locals.impersonatedBy != null) error(403, 'exit impersonation first');

  const permitted =
    mod.isModerator &&
    !mod.bannedAt &&
    !mod.deletedAt &&
    (dev || (mod.permissions ?? []).includes('impersonation'));
  if (!permitted) error(403, 'not permitted to impersonate');

  const userId = await readUserId(request);
  if (userId === mod.id) error(400, 'cannot impersonate self');
  // System accounts never get a session: User -1 (which owns system OAuth apps, and carries no marker) and
  // any account marked as one in its meta.
  if (userId <= 0 || (await isSystemAccountUser(userId))) {
    error(403, 'cannot impersonate a system account');
  }

  const target = await orUnavailable(getOrProduceSessionUser(userId));
  if (!target) error(404, 'no such user');

  const token = await orUnavailable(
    mintUserSession(target, userId, { parent: locals.session, impersonatedBy: mod.id })
  );
  // Audit BEFORE returning — if it throws, no token ships, so an un-audited impersonation can never happen.
  await trackImpersonation(mod.id, userId, 'on');
  return json({ token, userId });
};
