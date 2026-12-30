import { error, redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { requireAccess } from '$lib/server/access';
import { readLinkedAppeal } from '$lib/server/appeal-link.service';
import { int4Id } from '$lib/server/query';

/**
 * Sends an appeal's id to the queue that decides it. Open to every moderator, so the queue's own grant
 * is checked before the redirect: the address would say which kind of appeal it is.
 */
export const load: PageServerLoad = async ({ params, locals }) => {
  const id = int4Id.safeParse(params.id);
  const appeal = id.success ? await readLinkedAppeal(id.data) : null;
  if (!appeal) error(404, 'Appeal not found.');
  requireAccess(locals.user, appeal.path);
  redirect(303, appeal.href);
};
