import { fail, type Action } from '@sveltejs/kit';
import { z } from 'zod';
import { browsingLevels } from '@civitai/shared';
import { isCountedArticleImage } from './article-rating-inputs';
import { dbRead } from './db';
import { rateImages } from './image-rate';
import { int4Id } from './query';
import { listWithheldIds } from './retracted-media';

const rateInputSchema = z.object({
  reviewId: int4Id,
  imageId: int4Id,
  nsfwLevel: z.coerce.number().refine((l) => (browsingLevels as readonly number[]).includes(l)),
});

/**
 * `rateInput`: re-rate one image of a disputed article through the queues' own `rateImages`, while
 * the dispute is Pending. Only the article's counted images are taken, and never one withheld from moderators without the CSAM
 * grant, whoever asks. The article re-derives from the rating through the image's nsfw-level job.
 */
export const rateDisputeInputAction: Action = async ({ request, locals }) => {
  const parsed = rateInputSchema.safeParse(Object.fromEntries(await request.formData()));
  if (!parsed.success) return fail(400, { error: 'Invalid rating' });
  const { reviewId, imageId, nsfwLevel } = parsed.data;
  const refuse = (status: number, error: string) =>
    fail(status, { error, subject: `Image #${imageId}`, key: reviewId });

  const review = await dbRead
    .selectFrom('RatingReview')
    .select(['entityType', 'entityId', 'status'])
    .where('id', '=', reviewId)
    .executeTakeFirst();
  if (review?.entityType !== 'Article') return refuse(400, 'Not an article dispute.');
  if (review.status !== 'Pending') return refuse(409, 'This dispute is resolved. Reload.');
  if (!(await isCountedArticleImage(dbRead, review.entityId, imageId)))
    return refuse(409, "That image doesn't count toward this article's rating. Reload.");
  const withheld = await listWithheldIds([imageId], { csamReview: false }, 'rating-dispute-rate');
  if (withheld.has(imageId)) return refuse(403, "A withheld image can't be rated from a dispute.");

  const form = new FormData();
  form.set('imageIds', String(imageId));
  form.set('nsfwLevel', String(nsfwLevel));
  const result = await rateImages(form, locals, `Rating dispute #${reviewId}`);
  if ('success' in result) return { success: true };
  return refuse(result.status, result.data.error);
};
