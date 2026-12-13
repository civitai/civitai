import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireToken } from '$lib/server/token';
import { orchestratorClient } from '$lib/server/orchestrator';
import {
  claimDaily,
  datasetRatingFor,
  ratingPaused,
  warmDatasetRating,
} from '$lib/server/dataset-rating';
import { countDatasetMature } from '$lib/train-core';
import type { DatasetRatingCount } from '$lib/dataset-rating';
import { isDatasetBlobIds } from '$lib/orchestrator-core';
import { textCheckCookie } from '$lib/server/text-check';
import { datasetLogRef } from '$lib/server/dataset-ref';

// Review's mature count under the v2 rating, the count the submit will make from what is rated now,
// and a background start on rating the rest so the submit finds them rated. Off for this user: `enabled`
// false, and Review counts from the upload rating as before.
export const POST: RequestHandler = async ({ locals, request }) => {
  const rating = await datasetRatingFor(locals.user);
  if (!rating) return json({ enabled: false } satisfies DatasetRatingCount);

  const body = (await request.json().catch(() => null)) as { blobIds?: unknown } | null;
  const blobIds = body?.blobIds;
  if (!isDatasetBlobIds(blobIds)) error(400, 'Bad dataset rating request.');

  // Off past today's allowance: Review keeps its own count, the submit still counts server-side.
  if ((await claimDaily('lookups', locals.user.id, 1)) === 0)
    return json({ enabled: false } satisfies DatasetRatingCount);
  const token = await requireToken(locals, 'Rating is unavailable right now.');
  const count = await countDatasetMature(orchestratorClient(token), blobIds, rating);
  const unrated = count.images - count.rated;
  // Read before this request's job claims its sends, so those don't read as the cap being spent.
  const paused = unrated > 0 && (await ratingPaused(locals.user.id));
  warmDatasetRating(
    token,
    locals.user.id,
    rating.matureLevel,
    count.unratedKeys,
    textCheckCookie(locals, request),
    undefined,
    datasetLogRef(blobIds)
  );
  return json({
    enabled: true,
    // A blob this request could not read would count as not mature here, though Review's own upload
    // count knows its rating, so Review keeps that count.
    matureCount: count.failed > 0 ? null : count.mature,
    unrated,
    paused,
    verdicts: count.verdicts,
    levels: count.levels,
  } satisfies DatasetRatingCount);
};
