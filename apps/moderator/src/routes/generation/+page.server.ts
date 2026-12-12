import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { extractWorkflowId, generationRequestUrl } from '$lib/server/generation-request';

export const load: PageServerLoad = ({ url }) => {
  const q = url.searchParams.get('q')?.trim() ?? '';
  const workflowId = q ? extractWorkflowId(q) : null;
  if (workflowId) redirect(303, generationRequestUrl(workflowId));
  return { q, unrecognised: q !== '' };
};
