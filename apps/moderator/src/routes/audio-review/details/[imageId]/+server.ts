import { error, isHttpError, json, type RequestHandler } from '@sveltejs/kit';
import { z } from 'zod';
import { AUDIO_TABS, DEFAULT_AUDIO_TAB } from '$lib/audio-review';
import { RETRACTED_REFUSED } from '$lib/held-media';
import { holdsCsamReview } from '$lib/server/held-media';
import { canOpenCsamHolds, getSongDetails } from '$lib/server/audio-review.service';
import { int4Id } from '$lib/server/query';
import { restrictedImageAccess } from '$lib/server/retracted-media';

const NO_STORE = { 'cache-control': 'private, no-store' };

/**
 * The open song's facts, scans, cover, generation and owner on Audio review. Under the page's own
 * path, so its page grant gates it. A song withheld from this moderator is refused like its media.
 */
export const GET: RequestHandler = async ({ params, url, locals }) => {
  try {
    if (!locals.user) error(403, 'Not signed in.');
    const id = int4Id.safeParse(params.imageId);
    if (!id.success) error(400, 'Bad image id.');
    const { kept: withheld } = await restrictedImageAccess([id.data], {
      csamReview: holdsCsamReview(locals.user),
    }).catch(() => {
      error(503, 'Could not check this song; retry.');
    });
    if (withheld.size) error(404, RETRACTED_REFUSED);
    const tab = z.enum(AUDIO_TABS).catch(DEFAULT_AUDIO_TAB).parse(url.searchParams.get('tab'));
    const details = await getSongDetails(id.data, locals.user, tab, canOpenCsamHolds(locals));
    if (!details) error(404, 'Not a song.');
    return json(details, { headers: NO_STORE });
  } catch (e) {
    if (!isHttpError(e)) throw e;
    return json(e.body, { status: e.status, headers: NO_STORE });
  }
};
