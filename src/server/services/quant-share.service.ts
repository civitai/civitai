import { getWorkflow } from '@civitai/orchestration-client';
import type { ModelQuantizationStep, Workflow } from '@civitai/orchestration-client';
import type { NextApiRequest } from 'next';
import { dbRead, dbWrite } from '~/server/db/client';
import { getOrchestratorToken } from '~/server/orchestrator/get-orchestrator-token';
import { mayDownloadModelVersion } from '~/server/services/file.service';
import {
  createOrchestratorClient,
  internalOrchestratorClient,
} from '~/server/services/orchestrator/client';
import { getFeatureFlagsAsync } from '~/server/services/feature-flags.service';
import { isQuantStudioOn } from '~/server/services/quant-studio.service';
import { TRPCError } from '@trpc/server';
import {
  isPrismaUniqueViolation,
  throwBadRequestError,
  throwConflictError,
  throwNotFoundError,
} from '~/server/utils/errorHandling';
import { getPrimaryFile } from '~/server/utils/model-helpers';
import { claimRateLimitAttempt } from '~/server/utils/rate-limit-bucket';
import {
  QUANT_SHARE_DELIST_DAYS,
  QUANTS_SHARE_BUCKET,
  type QuantShareStatus,
} from '~/shared/constants/quant-studio.constants';
import { usageLimits } from '~/shared/constants/usage-limits';
import { versionIdFromAir } from '~/shared/utils/air';
import { ModelFileVisibility } from '~/shared/utils/prisma/enums';
import type { SessionUser } from '~/types/session';

/** The orchestrator keeps a quant for this long after it was last made or touched. */
const BLOB_TTL_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

// 403, not 401: the caller is signed in, so a client must not take it as an expired session.
const forbidden = (message: string) => new TRPCError({ code: 'FORBIDDEN', message });

type QuantBlob = { id: string; available: boolean; url?: string | null; size?: number };

/** The succeeded quantization step of a workflow, with its output file, or undefined. */
function quantStepOf(workflow: Workflow) {
  const step = workflow.steps?.find(
    (s): s is ModelQuantizationStep & { $type: 'modelQuantization' } =>
      s.$type === 'modelQuantization'
  );
  if (!step || step.status !== 'succeeded' || !step.output?.model) return undefined;
  return { step, blob: step.output.model as unknown as QuantBlob };
}

/**
 * Where a shared quant's file stands now: its download URL while the orchestrator holds it, gone,
 * or unknown when the orchestrator did not answer (callers then leave the status as it is).
 */
export async function readQuantBlob(share: { workflowId: string }) {
  const workflow = await getWorkflow({
    client: internalOrchestratorClient,
    path: { workflowId: share.workflowId },
  }).catch(() => undefined);
  if (!workflow?.data && workflow?.response?.status !== 404) return { state: 'unknown' as const };
  const found = workflow?.data ? quantStepOf(workflow.data) : undefined;
  if (!found?.blob.available || !found.blob.url) return { state: 'gone' as const };
  return { state: 'available' as const, url: found.blob.url };
}

/**
 * Lists a quant the caller made, on its source version's page. The version, format and blob are
 * read from the caller's own succeeded workflow, with their own orchestrator token.
 */
export async function shareQuant({
  workflowId,
  user,
  req,
}: {
  workflowId: string;
  user: SessionUser;
  req: NextApiRequest;
}) {
  // The Studio calls with a minted System key, which reads a moderator as a non-moderator
  // (withholdsModerator). The flags pick a rollout cohort, not a moderator right, so they are read for
  // the stored account, as the Quantize answer on /api/v1/permissions/check reads them.
  const stored = await dbRead.user.findUnique({
    where: { id: user.id },
    select: { isModerator: true },
  });
  const account = stored ? { ...user, isModerator: !!stored.isModerator } : user;
  const flags = await getFeatureFlagsAsync({ user: account });
  if (!flags.quantStudio || !flags.quantStudioShare)
    throw forbidden('Sharing quants is not available');

  const token = await getOrchestratorToken(user.id);
  const workflow = await getWorkflow({
    client: createOrchestratorClient(token),
    path: { workflowId },
  }).catch(() => undefined);
  const found = workflow?.data ? quantStepOf(workflow.data) : undefined;
  if (!found) throw throwNotFoundError('No finished quant with that id');
  const { step, blob } = found;

  const modelVersionId = versionIdFromAir(step.input.model);
  if (!modelVersionId) throw throwBadRequestError('Only quants of Civitai models can be shared');
  if (!(await mayDownloadModelVersion(modelVersionId, user)))
    throw forbidden('You cannot share quants of this model');

  // The source is the file other users download: live and public.
  const files = await dbRead.modelFile.findMany({
    where: {
      modelVersionId,
      deletedAt: null,
      replacedAt: null,
      visibility: ModelFileVisibility.Public,
    },
    select: { id: true, type: true, metadata: true },
  });
  const source = getPrimaryFile(
    files.map((f) => ({ ...f, metadata: (f.metadata ?? {}) as Record<string, unknown> }))
  );
  if (!source) throw throwNotFoundError('The source file is gone');

  const format = step.input.format;
  // A removal by the creator or a moderator (removedBy set) is final; a sweep delisting frees the pair.
  const taken = await dbRead.quantShare.findFirst({
    where: {
      sourceFileId: source.id,
      format,
      OR: [{ status: { not: 'removed' } }, { removedBy: { not: null } }],
    },
    select: { id: true, status: true, user: { select: { username: true } } },
  });
  if (taken?.status === 'removed') throw forbidden('This quant was removed from this model');
  const completedAt = step.completedAt ? new Date(step.completedAt) : new Date();
  const quant = {
    workflowId,
    blobKey: blob.id,
    sizeKB: (blob.size ?? 0) / 1024,
    expiresAt: new Date(completedAt.getTime() + BLOB_TTL_DAYS * DAY_MS),
    checkedAt: new Date(),
  };
  // A re-created quant revives the expired listing in place, still credited to its first sharer.
  if (taken?.status === 'expired') {
    const { count } = await dbWrite.quantShare.updateMany({
      where: { id: taken.id, status: 'expired' },
      data: { ...quant, status: 'available' },
    });
    if (!count) throw throwConflictError('That quant was just shared');
    return { id: taken.id };
  }
  if (taken) throw throwConflictError(`Already shared by @${taken.user.username}`);

  const record = await claimRateLimitAttempt({
    rules: usageLimits('quants.shared.daily'),
    keyName: QUANTS_SHARE_BUCKET,
    user,
    req,
  });
  try {
    const share = await dbWrite.quantShare.create({
      data: { modelVersionId, sourceFileId: source.id, format, userId: user.id, ...quant },
      select: { id: true },
    });
    await record();
    return share;
  } catch (error) {
    await record.refund();
    if (isPrismaUniqueViolation(error)) throw throwConflictError('That quant was just shared');
    throw error;
  }
}

/**
 * The quants listed on a version's page, ready ones first, newest first: none unless Quant Studio
 * is on for the caller and they may download the version.
 */
export async function getQuantShares(modelVersionId: number, user: SessionUser | undefined) {
  if (!user || !(await isQuantStudioOn(user))) return [];
  if (!(await mayDownloadModelVersion(modelVersionId, user))) return [];
  const rows = await dbRead.quantShare.findMany({
    where: { modelVersionId, status: { in: ['available', 'expired'] } },
    orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
    select: {
      id: true,
      format: true,
      sizeKB: true,
      status: true,
      createdAt: true,
      user: { select: { id: true, username: true } },
    },
  });
  return rows.map((r) => ({ ...r, status: r.status as QuantShareStatus }));
}

/** The source model's creator or a moderator delists a shared quant. */
export async function removeQuantShare({ id, user }: { id: number; user: SessionUser }) {
  const share = await dbRead.quantShare.findFirst({
    where: { id, status: { not: 'removed' } },
    select: { modelVersion: { select: { model: { select: { userId: true } } } } },
  });
  if (!share) throw throwNotFoundError('No shared quant with that id');
  if (!user.isModerator && share.modelVersion.model.userId !== user.id)
    throw forbidden('Only the creator of this model or a moderator can remove it');
  await dbWrite.quantShare.update({
    where: { id },
    data: { status: 'removed', removedAt: new Date(), removedBy: user.id },
  });
}

/** A live shared quant of this version, for the download route. */
export async function getQuantShareForDownload({
  id,
  modelVersionId,
}: {
  id: number;
  modelVersionId: number;
}) {
  return dbRead.quantShare.findFirst({
    where: { id, modelVersionId, status: { not: 'removed' } },
    select: { id: true, sourceFileId: true, workflowId: true, format: true, status: true },
  });
}

/** Writes only a change, so `checkedAt` on an expired row stays when it was found gone. */
export async function setQuantShareStatus(id: number, status: 'available' | 'expired') {
  await dbWrite.quantShare.updateMany({
    where: { id, status: { notIn: [status, 'removed'] } },
    data: {
      status,
      checkedAt: new Date(),
      ...(status === 'available'
        ? { expiresAt: new Date(Date.now() + BLOB_TTL_DAYS * DAY_MS) }
        : {}),
    },
  });
}

/** A share found gone stays listed as expired for `QUANT_SHARE_DELIST_DAYS` before it is delisted. */
export async function sweepQuantShares() {
  const now = Date.now();
  const delisted = await dbWrite.quantShare.updateMany({
    where: {
      status: 'expired',
      checkedAt: { lt: new Date(now - QUANT_SHARE_DELIST_DAYS * DAY_MS) },
    },
    data: { status: 'removed', removedAt: new Date() },
  });
  const due = await dbRead.quantShare.findMany({
    where: { status: 'available', expiresAt: { lt: new Date(now) } },
    select: { id: true, workflowId: true },
    orderBy: { expiresAt: 'asc' },
    take: 500,
  });
  let expired = 0;
  for (const share of due) {
    const blob = await readQuantBlob(share);
    if (blob.state === 'unknown') continue;
    if (blob.state === 'available')
      await dbWrite.quantShare.update({
        where: { id: share.id },
        data: { checkedAt: new Date(), expiresAt: new Date(Date.now() + BLOB_TTL_DAYS * DAY_MS) },
      });
    else {
      await setQuantShareStatus(share.id, 'expired');
      expired++;
    }
  }
  return { delisted: delisted.count, checked: due.length, expired };
}

/** The source file goes through the route's gate; the quant's URL replaces its file URL. */
export async function pickQuantDownload<R extends { status: string; url?: string }>({
  quantId,
  modelVersionId,
  gate,
}: {
  quantId: number;
  modelVersionId: number;
  gate: (args: { modelVersionId: number; fileId: number }) => Promise<R>;
}): Promise<{
  fileResult: R | { status: 'not-found' };
  modelVersionId: number;
  quant?: 'served' | 'expired' | 'unknown';
}> {
  const share = await getQuantShareForDownload({ id: quantId, modelVersionId });
  if (!share) return { fileResult: { status: 'not-found' }, modelVersionId };
  const fileResult = await gate({ modelVersionId, fileId: share.sourceFileId });
  if (fileResult.status !== 'success') return { fileResult, modelVersionId };
  const blob = await readQuantBlob(share);
  if (blob.state === 'unknown') return { fileResult, modelVersionId, quant: 'unknown' };
  if (blob.state !== 'available') {
    await setQuantShareStatus(share.id, 'expired');
    return { fileResult, modelVersionId, quant: 'expired' };
  }
  if (share.status !== 'available') await setQuantShareStatus(share.id, 'available');
  return { fileResult: { ...fileResult, url: blob.url }, modelVersionId, quant: 'served' };
}
