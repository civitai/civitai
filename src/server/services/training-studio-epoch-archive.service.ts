import type { BlobArchiveOutput } from '@civitai/orchestration-client';
import { getWorkflow as clientGetWorkflow } from '@civitai/orchestration-client';
import * as z from 'zod';
import { getOrchestratorToken } from '~/server/orchestrator/get-orchestrator-token';
import {
  createBlobArchive,
  MAX_BLOB_ARCHIVE_ENTRIES,
} from '~/server/services/orchestrator/blobArchive';
import { createOrchestratorClient } from '~/server/services/orchestrator/client';
import { studioWithheldWorkflowIds } from '~/server/services/orchestrator/training/studio-withheld';
import {
  throwAuthorizationError,
  throwBadRequestError,
  throwNotFoundError,
  throwServiceUnavailableError,
} from '~/server/utils/errorHandling';
import { usageLimits, type UsageLimitRef } from '~/shared/constants/usage-limits';

/**
 * Training Studio's "download all" checkpoint zips, built on the site's own orchestrator credential
 * (as the Studio's auto-label is) so the user is not charged for the archive step. That credential
 * can archive any blob, so this is the limit: the run is read with the caller's own token (the
 * orchestrator answers only for their workflows), and every entry must be a checkpoint that run's
 * training step produced.
 */

export const STUDIO_EPOCH_ARCHIVE_RATE_LIMIT = {
  // The in-app trainer's bucket: `claimRateLimitAttempt` refuses a key that isn't the rules' own.
  key: 'training:getEpochArchive',
  rules: usageLimits('training.epoch-archive-reads'),
} satisfies { key: string; rules: UsageLimitRef };

const MAX_PARTS = 10;

export const studioEpochArchiveSchema = z.object({
  workflowId: z.string().min(1).max(64),
  parts: z
    .array(
      z.object({
        // The orchestrator strips path components from entry names; refuse them rather than rely on it.
        archiveName: z
          .string()
          .min(1)
          .max(200)
          .regex(/^[^/\\]+\.zip$/),
        entries: z
          .array(
            z.object({
              blobId: z.string().min(1).max(200),
              fileName: z
                .string()
                .min(1)
                .max(200)
                .regex(/^[^/\\]+$/),
            })
          )
          .min(1)
          .max(MAX_BLOB_ARCHIVE_ENTRIES),
      })
    )
    .min(1)
    .max(MAX_PARTS),
});
export type StudioEpochArchiveInput = z.infer<typeof studioEpochArchiveSchema>;

type WorkflowLike = {
  tags?: string[] | null;
  steps?: Array<{ $type?: string; output?: unknown } | null> | null;
};

/**
 * The checkpoint blobs a Training Studio run produced: the available `model` blob of every epoch in
 * its `training` steps' output. Empty for anything that is not a training run.
 */
export function trainingRunCheckpointBlobIds(workflow: WorkflowLike): Set<string> {
  const ids = new Set<string>();
  if (!workflow.tags?.includes('training')) return ids;
  for (const step of workflow.steps ?? []) {
    if (step?.$type !== 'training') continue;
    const epochs = (step.output as { epochs?: unknown } | undefined)?.epochs;
    if (!Array.isArray(epochs)) continue;
    for (const epoch of epochs) {
      const model = (epoch as { model?: { id?: unknown; available?: unknown } } | null)?.model;
      if (model?.available && typeof model.id === 'string') ids.add(model.id);
    }
  }
  return ids;
}

/** Throws unless every entry of every part is a checkpoint `workflow` produced. */
export function assertArchivableParts(
  workflow: WorkflowLike,
  parts: StudioEpochArchiveInput['parts']
) {
  const allowed = trainingRunCheckpointBlobIds(workflow);
  if (allowed.size === 0) throw throwBadRequestError('Only a training run can be archived here.');
  for (const part of parts)
    for (const entry of part.entries)
      if (!allowed.has(entry.blobId))
        throw throwBadRequestError('Only checkpoints this training run produced can be archived.');
}

type Deps = {
  readWorkflow: (userId: number, workflowId: string) => Promise<WorkflowLike | undefined>;
  /** Taken down, deleted by a moderator, or weights-locked: the Studio withholds such a run's epochs. */
  isWithheld: (userId: number, workflowId: string, isModerator: boolean) => Promise<boolean>;
  archive: typeof createBlobArchive;
};

const defaultDeps: Deps = {
  async readWorkflow(userId, workflowId) {
    const token = await getOrchestratorToken(userId);
    const { data, error, response } = await clientGetWorkflow({
      client: createOrchestratorClient(token),
      path: { workflowId },
    });
    if (data) return data;
    if ((response?.status ?? (error as { status?: number } | undefined)?.status) === 404)
      return undefined;
    throw throwServiceUnavailableError('Archive services are temporarily unavailable.', error);
  },
  async isWithheld(userId, workflowId, isModerator) {
    const withheld = await studioWithheldWorkflowIds(userId, [workflowId], {
      lockedOnly: isModerator,
    });
    return withheld.includes(workflowId);
  },
  archive: createBlobArchive,
};

export async function createStudioEpochArchive(
  {
    userId,
    isModerator = false,
    workflowId,
    parts,
  }: StudioEpochArchiveInput & { userId: number; isModerator?: boolean },
  deps: Deps = defaultDeps
): Promise<Array<BlobArchiveOutput & { archiveName: string }>> {
  // The caller's own token: another user's run reads as missing.
  const workflow = await deps.readWorkflow(userId, workflowId);
  if (!workflow) throw throwNotFoundError('Training not found');
  assertArchivableParts(workflow, parts);
  if (await deps.isWithheld(userId, workflowId, isModerator))
    throw throwAuthorizationError("This training's files aren't available.");

  const archives: Array<BlobArchiveOutput & { archiveName: string }> = [];
  for (const { entries, archiveName } of parts)
    archives.push({ ...(await deps.archive({ entries, archiveName })), archiveName });
  return archives;
}
