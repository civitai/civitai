import { fail } from '@sveltejs/kit';
import { isRatingLevel } from '$lib/nsfw-levels';
import { holdsCsamReview } from '$lib/server/held-media';
import {
  BlockedImageRatingError,
  SongRatingRefusedError,
  updateImageNsfwLevel,
} from '$lib/server/image-nsfw-level';
import { parseIdList } from '$lib/server/query';
import { withheldRefusal } from '$lib/server/retracted-media';

const parseIds = (v: unknown): number[] => parseIdList(String(v ?? ''));

/** `setRating`: the posted `imageIds` rated `nsfwLevel`, one at a time, each failure named. Also
 *  Audio review's Set rating and a rating dispute's re-rate, which records its own `reason`. */
export async function rateImages(
  form: FormData,
  locals: App.Locals,
  reason = 'Moderator queue rating'
) {
  const imageIds = parseIds(form.get('imageIds'));
  const nsfwLevel = Number(form.get('nsfwLevel'));
  if (!imageIds.length) return fail(400, { error: 'Missing image id.' });
  if (!isRatingLevel(nsfwLevel)) return fail(400, { error: 'Invalid rating level.' });
  const withheldRating = await withheldRefusal(locals.user, imageIds);
  if (withheldRating) return fail(403, { error: withheldRating });

  // `updateImageNsfwLevel` throws bare Errors (missing image, Redis down). Uncaught, a form action
  // error replaces the queue with an error page, taking the record of what was already actioned
  // with it — and sometimes AFTER the rating committed. Same guard as Front Page Audit's.
  //
  // Sequential, and the failures are named: a partial batch the moderator cannot see is worse than
  // a refusal, because the images it did rate are indistinguishable from the ones it did not.
  const failed: number[] = [];
  // Refused, not failed: a song its scans have not reviewed, or a blocked image. Each says why.
  const refused: number[] = [];
  const reasons = new Set<string>();
  for (const id of imageIds) {
    try {
      await updateImageNsfwLevel({
        id,
        nsfwLevel,
        reason,
        userId: locals.user.id,
        csamReview: holdsCsamReview(locals.user),
      });
    } catch (e) {
      if (e instanceof SongRatingRefusedError || e instanceof BlockedImageRatingError) {
        refused.push(id);
        reasons.add(e.message);
        continue;
      }
      console.error('[images] setRating failed', { id, error: e });
      failed.push(id);
    }
  }
  // One card's refusal is that card's to show (`ratedImageId`); a batch's is the page's.
  const refusal = [...reasons].join(' ');
  if (refused.length === imageIds.length)
    return fail(409, {
      error: refusal,
      ...(imageIds.length === 1 ? { ratedImageId: imageIds[0] } : {}),
    });
  if (failed.length || refused.length)
    return fail(400, {
      error: [
        failed.length === imageIds.length
          ? 'Could not set that rating — reload the queue.'
          : `Rated ${imageIds.length - failed.length - refused.length} of ${imageIds.length}.`,
        failed.length && failed.length < imageIds.length ? `Failed: ${failed.join(', ')}.` : '',
        refused.length ? `Not rated: ${refused.join(', ')}. ${refusal}` : '',
      ]
        .filter(Boolean)
        .join(' '),
    });
  return { success: true, nsfwLevel };
}
