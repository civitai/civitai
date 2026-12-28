import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireToken } from '$lib/server/token';
import { blobHead, orchestratorClient } from '$lib/server/orchestrator';
import { claimDailyReturnable } from '$lib/server/dataset-rating';
import { isTrainingExperimental } from '$lib/server/flipt';
import { isDatasetBlobIds } from '$lib/orchestrator-core';
import { trainingNsfwLimit, type TrainingRunInput } from '$lib/train-core';
import { limitingBlobs, type DatasetLimitResult } from '$lib/dataset-limit';

// A null limit (not limited, past today's allowance, or anything unexpected) shows no warning on
// Review; the orchestrator limits the run either way.
export const POST: RequestHandler = async ({ locals, request }) => {
  const body = (await request.json().catch(() => null)) as {
    run?: unknown;
    blobIds?: unknown;
  } | null;
  if (!body?.run || typeof body.run !== 'object' || !isDatasetBlobIds(body.blobIds))
    error(400, 'Bad dataset limit request.');

  if (!(await isTrainingExperimental(locals.user)))
    return json({ limit: null } satisfies DatasetLimitResult);
  if ((await claimDailyReturnable('probes', locals.user.id, 1)).granted === 0)
    return json({ limit: null } satisfies DatasetLimitResult);
  const token = await requireToken(locals, 'Training is unavailable right now.');
  const nsfwLevel = await trainingNsfwLimit(
    orchestratorClient(token),
    body.run as TrainingRunInput
  ).catch(() => null);
  if (!nsfwLevel) return json({ limit: null } satisfies DatasetLimitResult);

  // Naming the files is one read each; without the allowance for it the warning goes out unnamed.
  const blobIds = [...new Set(body.blobIds)];
  const head = blobHead(token);
  const allowance = await claimDailyReturnable('probes', locals.user.id, blobIds.length);
  if (!head || allowance.granted < blobIds.length) {
    await allowance.giveBack(allowance.granted);
    return json({ limit: { nsfwLevel, blobIds: [] } } satisfies DatasetLimitResult);
  }
  return json({
    limit: { nsfwLevel, blobIds: await limitingBlobs(head, blobIds) },
  } satisfies DatasetLimitResult);
};
