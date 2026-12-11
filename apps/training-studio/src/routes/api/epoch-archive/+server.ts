import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireToken } from '$lib/server/token';
import { createEpochArchive } from '$lib/server/orchestrator';
import {
  ArchiveRejectedError,
  NothingToArchiveError,
  RunNotFoundError,
} from '$lib/orchestrator-core';
import { askerOf, assertNotWithheld, RunWithheldError } from '$lib/server/withheld';
import { MainAppRefusalError, mainAppEpochArchive } from '$lib/server/main-app-epoch-archive';
import { textCheckCookie } from '$lib/server/text-check';

// POST — it builds archives, so it must not be a prefetchable GET.
export const POST: RequestHandler = async ({ locals, request, url }) => {
  const id = url.searchParams.get('id');
  if (!id) error(400, 'Missing run id.');
  const kind = url.searchParams.get('kind') ?? 'weights';
  if (kind !== 'weights') error(400, 'Unknown archive kind.');
  const token = await requireToken(locals, 'Archive downloads are unavailable right now.');
  const archive = mainAppEpochArchive(textCheckCookie(locals, request));
  if (!archive) error(503, 'Archive downloads are unavailable right now.');
  try {
    await assertNotWithheld(askerOf({ locals, request }), id);
    return json(await createEpochArchive(token, id, kind, archive));
  } catch (err) {
    if (err instanceof RunNotFoundError) error(404, 'Training not found.');
    if (err instanceof RunWithheldError) error(403, err.message);
    if (err instanceof MainAppRefusalError) error(err.status, err.message);
    if (err instanceof NothingToArchiveError)
      error(
        409,
        kind === 'weights'
          ? 'No checkpoint weights are ready to download yet.'
          : 'No sample images are ready to download yet.'
      );
    if (err instanceof ArchiveRejectedError)
      error(400, "The orchestrator couldn't archive this run.");
    console.warn('[training-studio] epoch archive failed', err);
    error(502, "Couldn't build the archive — try again in a moment.");
  }
};
