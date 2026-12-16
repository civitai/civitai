import type { Actions, PageServerLoad } from './$types';
import {
  ratingDisputeTriageLoad,
  resolveRatingDisputeAction,
} from '$lib/server/rating-dispute-queue';
import { rateDisputeInputAction } from '$lib/server/rating-dispute-rate-input';

export const load: PageServerLoad = ({ url, locals }) => ratingDisputeTriageLoad(url, locals.user);

export const actions: Actions = {
  resolve: resolveRatingDisputeAction,
  rateInput: rateDisputeInputAction,
};
