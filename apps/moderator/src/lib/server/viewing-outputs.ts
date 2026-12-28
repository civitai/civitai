import type { RequestEvent } from '@sveltejs/kit';
import type { PermissionId } from '$lib/permissions';
import { requiresGrant } from './access';

/**
 * An action on a user's generated outputs: its own permission, and seeing them
 * (`user.generations.view`) as the page load requires, so a hand-made POST cannot act on outputs the
 * moderator may not view.
 */
export const viewingOutputs = <E extends RequestEvent, R>(
  id: PermissionId,
  handler: (event: E) => R
) => requiresGrant('user.generations.view', requiresGrant(id, handler));
