import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { parseQueryKeys } from '$lib/server/query';
import { getDisagreements } from '$lib/server/v3-lab/browse';
import { browseSchema } from '$lib/v3-lab';

// The page sends the head its load resolved, so paging does not re-read the options.
export const GET: RequestHandler = async ({ url }) => {
  const filters = parseQueryKeys(url, browseSchema);
  return json(filters.ref ? await getDisagreements(filters) : { rows: [], more: false });
};
