import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { parseQueryKeys } from '$lib/server/query';
import { getDisagreements } from '$lib/server/v3-lab/browse';
import { V3_LAB_RUN, browseSchema } from '$lib/v3-lab';

// The page sends the head its load resolved, so paging does not re-read the options.
export const GET: RequestHandler = async ({ url, locals }) => {
  if (!locals.grants[V3_LAB_RUN]) error(403, 'The V3 Lab run grant is needed to browse.');
  const filters = parseQueryKeys(url, browseSchema);
  return json(filters.ref ? await getDisagreements(filters) : { rows: [], more: false });
};
