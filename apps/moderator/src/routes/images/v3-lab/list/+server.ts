import { json } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/api-guard';
import type { RequestHandler } from './$types';
import { parseQueryKeys } from '$lib/server/query';
import { getDisagreements } from '$lib/server/v3-lab/browse';
import { V3_LAB_RUN, browseSchema } from '$lib/v3-lab';

// The page sends the head its load resolved, so paging does not re-read the options.
export const GET: RequestHandler = async ({ url, locals }) => {
  requirePermission(locals, V3_LAB_RUN);
  const filters = parseQueryKeys(url, browseSchema);
  return json(
    filters.ref ? await getDisagreements(filters) : { rows: [], more: false, capped: false }
  );
};
