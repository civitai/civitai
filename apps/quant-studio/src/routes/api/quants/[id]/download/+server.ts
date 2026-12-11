import { error, json } from '@sveltejs/kit';
import { getQuant, quantDownloadUrl } from '$lib/server/orchestrator';
import { requireToken } from '$lib/server/token';
import type { RequestHandler } from './$types';

// POST, not a GET redirect: the web component reaches this through its host, so it needs the URL back.
export const POST: RequestHandler = async ({ params, locals }) => {
  const token = await requireToken(locals);
  const row = await getQuant(token, params.id);
  if (!row) error(404, 'Quant not found.');
  if (row.state === 'expired') error(410, 'This quant expired. Re-create it to download it again.');
  if (row.state !== 'ready' || !row.blobId) error(409, "This quant isn't ready yet.");
  const url = await quantDownloadUrl(token, row.blobId);
  if (!url) error(410, 'This quant expired. Re-create it to download it again.');
  return json({ url });
};
