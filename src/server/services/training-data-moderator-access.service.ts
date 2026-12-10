import type { IncomingMessage } from 'http';
import type { NextApiRequest } from 'next';
import { isTrainingDataRestricted } from '@civitai/db-queries/training-data-restricted';
import { kyselyWrite } from '~/server/db/kyselyDb';
import { logToAxiom } from '~/server/logging/client';
import { getFeatureFlags } from '~/server/services/feature-flags.service';
import { trackModActivity } from '~/server/services/moderator.service';

/**
 * Whether a moderator may take this version's training data, on any path that serves it: a version
 * the shared check restricts needs the `csamReports` grant, and is recorded before anything is served.
 * A failed check or a failed record is a no.
 */
export async function moderatorMayTakeTrainingData(
  user: { id: number },
  modelVersionId: number,
  req?: NextApiRequest | IncomingMessage
): Promise<boolean> {
  // Primary: a mark the replica has not seen yet still counts.
  const restricted = await isTrainingDataRestricted(kyselyWrite, modelVersionId, (e) =>
    logToAxiom({
      name: 'training-data-resolve-check',
      type: 'error',
      modelVersionId,
      error: (e as Error)?.message,
    })
  );
  if (!restricted) return true;
  if (
    !getFeatureFlags({ user: user as Parameters<typeof getFeatureFlags>[0]['user'], req })
      .csamReports
  )
    return false;
  return trackModActivity(user.id, {
    entityType: 'modelVersion',
    activity: 'trainingData:resolveRestricted',
    entityId: modelVersionId,
  })
    .then(() => true)
    .catch(() => false);
}
