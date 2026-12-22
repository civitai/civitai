import { z } from 'zod';
import type { PageServerLoad } from './$types';
import {
  GENERATION_DISPUTE_TABS,
  listGenerationDisputes,
} from '$lib/server/generation-disputes.service';
import { parseQueryKeys } from '$lib/server/query';

// Read key by key, so the load does not rerun on a query param it does not use.
const querySchema = z.object({
  tab: z.enum(GENERATION_DISPUTE_TABS).catch('Pending'),
  q: z.string().trim().max(100).catch(''),
  waiting: z.literal('1').optional().catch(undefined),
  page: z.coerce.number().int().min(1).max(500).catch(1),
});

// The page grant is its own NAVIGATION entry's. The list reads only Postgres; the open dispute reads
// the orchestrator, on its own page.
export const load: PageServerLoad = async ({ url }) => {
  const { tab, q, waiting, page } = parseQueryKeys(url, querySchema);
  const result = await listGenerationDisputes({ tab, q, waiting: !!waiting, page });
  return { ...result, filters: { tab, q, waiting: !!waiting }, page };
};
