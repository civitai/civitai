import { isQuantBaseAllowed } from '@civitai/shared/quant-license';
import { TRPCError } from '@trpc/server';
import type { NextApiRequest } from 'next';
import { constants } from '~/server/common/constants';
import { dbRead } from '~/server/db/client';
import { getFeatureFlagsAsync } from '~/server/services/feature-flags.service';
import { mayDownloadModelVersion } from '~/server/services/file.service';
import { claimRateLimitAttempt } from '~/server/utils/rate-limit-bucket';
import { QUANTS_SUBMIT_BUCKET } from '~/shared/constants/quant-studio.constants';
import { usageLimits } from '~/shared/constants/usage-limits';
import type { SessionUser } from '~/types/session';

/** Whether Quant Studio is on for this user. No request: the answer is about the user, not the caller. */
export async function isQuantStudioOn(user: SessionUser): Promise<boolean> {
  return (await getFeatureFlagsAsync({ user })).quantStudio;
}

async function mayQuantizeModelVersion(modelVersionId: number, user: SessionUser | undefined) {
  if (!user || !(await isQuantStudioOn(user))) return false;
  const version = await dbRead.modelVersion.findUnique({
    where: { id: modelVersionId },
    select: { baseModel: true, model: { select: { userId: true } } },
  });
  if (!isQuantBaseAllowed(version?.baseModel)) return false;
  if (version?.model.userId !== constants.system.officialUserId) return false;
  return mayDownloadModelVersion(modelVersionId, user);
}

/**
 * The `Quantize` answer per version. With `submit`, the one version asked about is a quantize
 * request about to run: an allowed answer counts toward `quants.daily`, and is no once the user is
 * at it.
 */
export async function answerQuantize({
  versionIds,
  user,
  submit,
  req,
}: {
  versionIds: number[];
  user: SessionUser | undefined;
  submit: boolean;
  req: NextApiRequest;
}): Promise<Record<number, boolean>> {
  const answers = await Promise.all(versionIds.map((id) => mayQuantizeModelVersion(id, user)));
  if (submit && user && answers[0]) {
    try {
      const record = await claimRateLimitAttempt({
        rules: usageLimits('quants.daily'),
        keyName: QUANTS_SUBMIT_BUCKET,
        user,
        req,
      });
      await record();
    } catch (error) {
      if (!(error instanceof TRPCError && error.code === 'TOO_MANY_REQUESTS')) throw error;
      answers[0] = false;
    }
  }
  return Object.fromEntries(versionIds.map((id, i) => [id, answers[i]]));
}
