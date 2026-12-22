import { fail } from '@sveltejs/kit';
import { z } from 'zod';
import type { Actions, PageServerLoad } from './$types';
import { parseIdList, parseQuery } from '$lib/server/query';
import { getImageTagReviewQueue, moderateImageTags } from '$lib/server/image-tags.service';
import { holdsCsamReview } from '$lib/server/held-media';
import { withheldRefusal, withheldRow, withheldRows } from '$lib/server/retracted-media';
import { WithheldImageError } from '$lib/server/withheld-write';

const querySchema = z.object({
  cursor: z.coerce.number().int().positive().optional().catch(undefined),
  limit: z.coerce.number().int().min(10).max(100).catch(50),
});

export const load: PageServerLoad = async ({ url, locals }) => {
  const { cursor, limit } = parseQuery(url, querySchema);
  const { items, nextCursor } = await getImageTagReviewQueue({ cursor, limit });
  return {
    limit,
    wide: true,
    items: await withheldRows(items, locals.user, 'image-tags', (i) => i.id, withheldRow),
    nextCursor,
  };
};

// Access is enforced globally (hooks.server.ts). `disable=true` approves the removal (tag disabled),
// `disable=false` keeps it; either clears needsReview. A `tagId` scopes it to one tag; omitting it acts
// on every needsReview Moderation tag on the image.
export const actions: Actions = {
  moderate: async ({ request, locals }) => {
    const form = await request.formData();
    const imageId = Number(form.get('imageId'));
    const disable = form.get('disable') === 'true';
    const rawTagId = form.get('tagId');
    const tagId = rawTagId != null && rawTagId !== '' ? Number(rawTagId) : undefined;

    if (!imageId) return fail(400, { error: 'Missing image id.' });
    if (tagId !== undefined && !Number.isFinite(tagId))
      return fail(400, { error: 'Invalid tag id.' });
    const withheld = await withheldRefusal(locals.user, [imageId]);
    if (withheld) return fail(403, { error: withheld });

    try {
      const { tagIds } = await moderateImageTags({
        imageId,
        tagIds: tagId !== undefined ? [tagId] : undefined,
        disable,
        userId: locals.user.id,
        withheldFor: { csamReview: holdsCsamReview(locals.user) },
      });
      return { success: true, imageId, tagIds, disable };
    } catch (e) {
      if (e instanceof WithheldImageError)
        return fail(403, { error: e.message, refused: e.imageIds });
      throw e;
    }
  },

  // Bulk verdict over the selected cards — acts on every needsReview tag of each image.
  bulkModerate: async ({ request, locals }) => {
    const form = await request.formData();
    const disable = form.get('disable') === 'true';
    const imageIds = parseIdList(String(form.get('imageIds') ?? ''));
    const withheld = await withheldRefusal(locals.user, imageIds);
    if (withheld) return fail(403, { error: withheld });

    const withheldFor = { csamReview: holdsCsamReview(locals.user) };
    const results = await Promise.allSettled(
      imageIds.map((imageId) =>
        moderateImageTags({ imageId, disable, userId: locals.user.id, withheldFor })
      )
    );
    const refused: number[] = [];
    for (const result of results) {
      if (result.status === 'fulfilled') continue;
      if (!(result.reason instanceof WithheldImageError)) throw result.reason;
      refused.push(...result.reason.imageIds);
    }
    // The other images were written, so the page takes back only these.
    if (refused.length)
      return fail(403, { error: new WithheldImageError(refused).message, refused });
    return { success: true };
  },
};
