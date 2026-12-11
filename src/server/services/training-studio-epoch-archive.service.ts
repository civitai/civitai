import type { BlobArchiveOutput } from '@civitai/orchestration-client';
import { TRAINING_RUN_WITHHELD_CODE } from '@civitai/shared/training-options';
import { getWorkflow as clientGetWorkflow } from '@civitai/orchestration-client';
import { getOrchestratorToken } from '~/server/orchestrator/get-orchestrator-token';
import type { StudioEpochArchiveInput } from '~/server/schema/training-studio-epoch-archive.schema';
import { createBlobArchive } from '~/server/services/orchestrator/blobArchive';
import { createOrchestratorClient } from '~/server/services/orchestrator/client';
import {
  finishedEpochCheckpoints,
  type AnyEpoch,
} from '~/server/services/orchestrator/training/training-epoch-blobs';
import { studioWithheldWorkflowIds } from '~/server/services/orchestrator/training/studio-withheld';
import { TRPCError } from '@trpc/server';
import {
  throwBadRequestError,
  throwNotFoundError,
  throwServiceUnavailableError,
} from '~/server/utils/errorHandling';
import { usageLimits, type UsageLimitRef } from '~/shared/constants/usage-limits';

/** A withheld run's refusal. */
export class TrainingRunWithheldError extends TRPCError {
  constructor() {
    super({ code: 'FORBIDDEN', message: "This training's files aren't available." });
  }
}

/** The endpoint's 403 body for a withheld run, or null for any other error. The Studio tells it
 *  from an access-gate 403 by its `code`. */
export function withheldRefusalBody(e: unknown) {
  return e instanceof TrainingRunWithheldError
    ? { error: e.message, code: TRAINING_RUN_WITHHELD_CODE }
    : null;
}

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

/** One rate-limit attempt per part: each part is its own archive step on the site credential. */
export async function claimArchiveAttempts(
  parts: number,
  claim: () => Promise<() => Promise<unknown>>
) {
  for (let i = 0; i < parts; i++) {
    const record = await claim();
    await record();
  }
}

type WorkflowLike = {
  tags?: string[] | null;
  steps?: Array<{ $type?: string; output?: unknown } | null> | null;
};

/**
 * The checkpoint blob ids a training run produced: the shared finished-checkpoint rule over its
 * `training` steps, narrowed to epochs marked available. Empty for anything that is not a training run.
 */
export function trainingRunCheckpointBlobIds(workflow: WorkflowLike): Set<string> {
  const ids = new Set<string>();
  if (!workflow.tags?.includes('training')) return ids;
  for (const step of workflow.steps ?? []) {
    if (step?.$type !== 'training') continue;
    const epochs = (step.output as { epochs?: unknown } | undefined)?.epochs;
    if (!Array.isArray(epochs)) continue;
    // Stricter than the shared rule on this gate: only an epoch marked available, by its model id.
    const strict = (epochs as AnyEpoch[]).flatMap((e) =>
      e?.model?.available && typeof e.model.id === 'string'
        ? [{ model: { id: e.model.id, available: true } } as AnyEpoch]
        : []
    );
    for (const checkpoint of finishedEpochCheckpoints(strict))
      for (const key of checkpoint.keys) ids.add(key);
  }
  return ids;
}

/** Throws unless every entry of every part is a checkpoint `workflow` produced, each at most once:
 *  one request builds no more than the run's own checkpoints on the site credential. */
export function assertArchivableParts(
  workflow: WorkflowLike,
  parts: StudioEpochArchiveInput['parts']
) {
  const allowed = trainingRunCheckpointBlobIds(workflow);
  if (allowed.size === 0) throw throwBadRequestError('Only a training run can be archived here.');
  const seen = new Set<string>();
  for (const part of parts)
    for (const entry of part.entries) {
      if (!allowed.has(entry.blobId))
        throw throwBadRequestError('Only checkpoints this training run produced can be archived.');
      if (seen.has(entry.blobId))
        throw throwBadRequestError('Each checkpoint can be archived once.');
      seen.add(entry.blobId);
    }
}

type Deps = {
  readWorkflow: (userId: number, workflowId: string) => Promise<WorkflowLike | undefined>;
  /** Taken down, deleted by anyone but its owner, or weights-locked: the Studio withholds such a run's epochs. */
  isWithheld: (userId: number, workflowId: string, isModerator: boolean) => Promise<boolean>;
  archive: typeof createBlobArchive;
};

/** A moderator is held to the weights lock only; anyone else also to takedown and deletion. */
export function isWithheldVia(withheldIds: typeof studioWithheldWorkflowIds): Deps['isWithheld'] {
  return async (userId, workflowId, isModerator) => {
    const withheld = await withheldIds(userId, [workflowId], { lockedOnly: isModerator });
    return withheld.includes(workflowId);
  };
}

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
  isWithheld: isWithheldVia(studioWithheldWorkflowIds),
  archive: createBlobArchive,
};

/** The endpoint's work for the session user: one rate-limit attempt per part, then the archives.
 *  Moderator status comes from the session, never the request. */
export async function archiveForSessionUser(
  user: { id: number; isModerator?: boolean },
  input: StudioEpochArchiveInput,
  claim: () => Promise<() => Promise<unknown>>,
  deps: Deps = defaultDeps
) {
  await claimArchiveAttempts(input.parts.length, claim);
  return createStudioEpochArchive(
    { ...input, userId: user.id, isModerator: !!user.isModerator },
    deps
  );
}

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
  if (await deps.isWithheld(userId, workflowId, isModerator)) throw new TrainingRunWithheldError();

  const archives: Array<BlobArchiveOutput & { archiveName: string }> = [];
  for (const { entries, archiveName } of parts)
    archives.push({ ...(await deps.archive({ entries, archiveName })), archiveName });
  return archives;
}
