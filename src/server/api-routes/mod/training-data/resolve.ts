import * as z from 'zod';
import { isTrainingDataRestricted } from '@civitai/db-queries/training-data-restricted';
import { dbRead } from '~/server/db/client';
import { kyselyWrite } from '~/server/db/kyselyDb';
import { getFeatureFlags } from '~/server/services/feature-flags.service';
import { trackModActivity } from '~/server/services/moderator.service';
import { logToAxiom } from '~/server/logging/client';
import { pickBestTrainingFile } from '~/server/schema/model-file.schema';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';
import { isTrustedOrchestratorUrl } from '~/server/services/orchestrator/trusted-blob-url';
import { throwAuthorizationError, throwNotFoundError } from '~/server/utils/errorHandling';
import { isWeightsLocked } from '~/shared/constants/model-version-flags.constants';
import { resolveDownloadUrl } from '~/utils/delivery-worker';
import { resolveActorFor } from '~/utils/resolve-attribution';
import { studioRunOfVersion } from '~/server/services/orchestrator/training/studio-run-link';

export default defineModeratorEndpoint('trainingData.resolve', {
  summary: "Resolve a version's training data to a signed download URL.",
  returns: '{ url, name }',
  notes: [
    'Scoped to `Training Data` on the named version — it cannot be used to reach model weights.',
    'The URL is short-lived and grants whoever holds it the bytes; treat it as the evidence itself.',
  ],
  rateLimit: { max: 60, windowSeconds: 60 },
  input: z.object({
    modelVersionId: z.coerce
      .number()
      .int()
      .positive()
      .describe('The version whose training data to resolve.'),
  }),
  async handler(input, { actor, req }) {
    const files = await dbRead.modelFile.findMany({
      where: { modelVersionId: input.modelVersionId, type: 'Training Data', dataPurged: false },
      select: {
        id: true,
        url: true,
        name: true,
        metadata: true,
        deletedAt: true,
        modelVersion: { select: { meta: true, flags: true, model: { select: { meta: true } } } },
      },
    });

    // The same scoring the review pages use, so the bytes match the workflow the page is showing.
    const file = pickBestTrainingFile(files);
    // Thrown, not returned: the wrapper maps a TRPCError to its status, and a returned `{error}` would
    // be sent as a 200 with an error-shaped body.
    if (!file) throw throwNotFoundError('No training data on this version');
    // A weights-locked version's files reach no one, moderators included.
    if (isWeightsLocked(file.modelVersion.flags))
      throw throwAuthorizationError("This version's weights are locked.");
    // A Training Studio `Training Data` row points at the trained epoch until the dataset archive job
    // swaps in the zip. Keyed on the server-owned version and model meta and the url itself because
    // the row's own metadata is the owner's to edit.
    const studioWorkflowId = studioRunOfVersion(
      file.modelVersion.meta,
      file.modelVersion.model.meta
    );
    const { selectedEpochUrl } = (file.metadata ?? {}) as { selectedEpochUrl?: string };
    if (studioWorkflowId && (file.url === selectedEpochUrl || isTrustedOrchestratorUrl(file.url)))
      throw throwNotFoundError(
        'This version was trained in the Training Studio and its dataset has not been archived yet. Open it on the training data review page.'
      );

    // Primary: a mark the replica has not seen yet still counts. Fails closed.
    const restricted = await isTrainingDataRestricted(kyselyWrite, input.modelVersionId, (e) =>
      logToAxiom({
        name: 'training-data-resolve-check',
        type: 'error',
        modelVersionId: input.modelVersionId,
        error: (e as Error)?.message,
      })
    );
    if (restricted) {
      if (!getFeatureFlags({ user: actor, req }).csamReports)
        throw throwAuthorizationError('You do not have access to this training data.');
      // Recorded before the URL exists: the endpoint's own audit row is written after the handler.
      const audited = await trackModActivity(actor.id, {
        entityType: 'modelVersion',
        activity: 'trainingData:resolveRestricted',
        entityId: input.modelVersionId,
      })
        .then(() => true)
        .catch(() => false);
      if (!audited) throw throwAuthorizationError('Training data access could not be recorded.');
    }

    try {
      const { url } = await resolveDownloadUrl(file.id, file.url, file.name, {
        caller: 'training-data',
        actor: resolveActorFor(actor),
      });
      return { url, name: file.name, affected: { modelVersionIds: [input.modelVersionId] } };
    } catch (e) {
      // Storage resolver and delivery-worker fallback both rejected it: registered but not deliverable.
      // Logged because the two causes are indistinguishable to the caller — a genuinely broken key and
      // a storage outage both read as "this version could not be resolved", and only one of them is
      // every version at once.
      logToAxiom({
        name: 'training-data-resolve',
        type: 'error',
        modelVersionId: input.modelVersionId,
        fileId: file.id,
        error: (e as Error)?.message,
      });
      throw throwNotFoundError('Training data could not be resolved');
    }
  },
});
