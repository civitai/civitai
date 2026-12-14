import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireToken } from '$lib/server/token';
import { createEpochArchive } from '$lib/server/orchestrator';
import { askerOf, assertNotWithheld } from '$lib/server/withheld';
import { archiveRefusal, mainAppEpochArchive } from '$lib/server/main-app-epoch-archive';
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
    const refusal = archiveRefusal(err, kind);
    if (refusal) error(refusal.status, refusal.message);
    console.warn('[training-studio] epoch archive failed', err);
    error(502, "Couldn't build the archive — try again in a moment.");
  }
};
