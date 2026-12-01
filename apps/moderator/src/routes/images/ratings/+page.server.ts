import { fail } from '@sveltejs/kit';
import { z } from 'zod';
import type { Actions, PageServerLoad } from './$types';
import { parseQuery } from '$lib/server/query';
import { getImageRatingRequests } from '$lib/server/image-rating-review.service';
import {
  BlockedImageRatingError,
  SongRatingRefusedError,
  updateImageNsfwLevel,
} from '$lib/server/image-nsfw-level';
import { holdsCsamReview } from '$lib/server/held-media';
import { WithheldImageError } from '$lib/server/withheld-write';
import { isRatingLevel } from '$lib/nsfw-levels';
import { withheldRefusal, withheldRow, withheldRows } from '$lib/server/retracted-media';

const querySchema = z.object({
  cursor: z.coerce.number().int().positive().optional().catch(undefined),
  limit: z.coerce.number().int().min(10).max(100).catch(50),
});

export const load: PageServerLoad = async ({ url, locals }) => {
  const { cursor, limit } = parseQuery(url, querySchema);
  const { items, nextCursor } = await getImageRatingRequests({ cursor, limit });
  return {
    limit,
    wide: true,
    items: await withheldRows(items, locals.user, 'image-ratings', (i) => i.id, withheldRow),
    nextCursor,
  };
};

// Access is enforced globally (hooks.server.ts). The mutation runs internally via Kysely.
export const actions: Actions = {
  setLevel: async ({ request, locals }) => {
    const form = await request.formData();
    const id = Number(form.get('id'));
    const nsfwLevel = Number(form.get('nsfwLevel'));

    if (!id) return fail(400, { error: 'Missing image id.' });
    if (!isRatingLevel(nsfwLevel)) return fail(400, { error: 'Invalid rating level.' });
    const withheld = await withheldRefusal(locals.user, [id]);
    if (withheld) return fail(403, { error: withheld, id });

    try {
      await updateImageNsfwLevel({
        id,
        nsfwLevel,
        status: 'Actioned',
        reason: 'Moderator rating review',
        userId: locals.user.id,
        csamReview: holdsCsamReview(locals.user),
      });
    } catch (e) {
      if (e instanceof WithheldImageError) return fail(403, { error: e.message, id });
      if (e instanceof SongRatingRefusedError || e instanceof BlockedImageRatingError)
        return fail(409, { error: e.message, id });
      throw e;
    }
    return { success: true, id, nsfwLevel };
  },
};
