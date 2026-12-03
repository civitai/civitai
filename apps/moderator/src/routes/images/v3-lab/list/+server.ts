import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { parseQueryKeys } from '$lib/server/query';
import { getBrowseOptions, getDisagreements } from '$lib/server/v3-lab/browse';
import { browseSchema } from '$lib/v3-lab';

export const GET: RequestHandler = async ({ url }) => {
  const filters = parseQueryKeys(url, browseSchema);
  const { ref } = await getBrowseOptions(filters);
  return json(ref ? await getDisagreements({ ...filters, ref }) : { rows: [], total: 0 });
};
