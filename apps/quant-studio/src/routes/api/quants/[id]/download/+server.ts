import { quantNotice } from '@civitai/shared/quant-license';
import { error, json } from '@sveltejs/kit';
import { formatLabel, primaryPrecision } from '$lib/quant-core';
import { OrchestratorError, quantDownloadUrl, requireQuant } from '$lib/server/orchestrator';
import { versionStillHeld } from '$lib/server/quants';
import { requireToken } from '$lib/server/token';
import type { RequestHandler } from './$types';

const EXPIRED = 'This quant expired. Re-create it to download it again.';

// POST, not a GET redirect: the web component reaches this through its host, so it needs the URL back.
export const POST: RequestHandler = async ({ params, locals }) => {
  const token = await requireToken(locals);
  const row = await requireQuant(token, params.id);
  if (row.state === 'expired') error(410, EXPIRED);
  if (row.state === 'blocked') error(403, 'This quant was blocked and cannot be downloaded.');
  if (row.state !== 'ready' || !row.blobId) error(409, "This quant isn't ready yet.");
  // A quant is only as downloadable as its source: a version taken down or no longer downloadable
  // by this user takes its quants with it.
  const version = row.modelVersionId && (await versionStillHeld(token, locals, row.modelVersionId));
  if (!version)
    error(403, "You can't download this model any more, so you can't download its quant.");
  let url: string | null;
  try {
    url = await quantDownloadUrl(token, row.blobId);
  } catch (err) {
    if (err instanceof OrchestratorError)
      error(502, "Couldn't prepare the download. Try again in a minute.");
    throw err;
  }
  if (!url) error(410, EXPIRED);
  const notice = quantNotice(version.baseModel, {
    from: row.sourcePrecision ?? primaryPrecision(version) ?? 'full precision',
    to: formatLabel(row.format),
  });
  return json({ url, notice });
};
