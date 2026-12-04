import { isPaidAccessActive } from '@civitai/buzz';
import { getPaidAccess } from '~/server/services/paid-access.service';
import { isWeightsLocked } from '~/shared/constants/model-version-flags.constants';
import { isModelWithheld } from '~/shared/utils/model-withhold';
import { ModelModifier, ModelStatus } from '~/shared/utils/prisma/enums';

/**
 * The model-version checks shared by the download route (`getFileForModelVersion`) and the
 * download-link generation fetch (`checkGenerationFetch`). Each caller decides who may bypass a
 * check; the check itself lives here once so the two cannot disagree on what it means.
 */
type GatedVersion = {
  status: string;
  model: { status: string; mode: string | null };
};

/** Deleted by its owner or the system, DMCA removals included. */
export const isModelDeleted = (version: GatedVersion) =>
  version.model.status === ModelStatus.Deleted;

export const isModelArchived = (version: GatedVersion) =>
  version.model.mode === ModelModifier.Archived;

export const isModelTakenDown = (version: GatedVersion) => isModelWithheld(version.model);

/** Both the model and the version are published. */
export const isVersionPublished = (version: GatedVersion) =>
  version.model.status === ModelStatus.Published && version.status === ModelStatus.Published;

/** Whether the version is behind an active paid-access (early access) window, and when it ends. */
export async function getVersionEarlyAccess(modelVersionId: number) {
  const paidAccess = (await getPaidAccess('ModelVersion', [modelVersionId]))[modelVersionId];
  return {
    inEarlyAccess: !!paidAccess && isPaidAccessActive(paidAccess),
    deadline: paidAccess?.endsAt ?? undefined,
  };
}

/**
 * The weights lock: only Civitai's generation service, as a provider principal, may fetch the
 * version's files. Every download path refuses everyone else with it, moderators, the owner and
 * buyers included, before any of those exceptions apply.
 */
export const isVersionWeightsLocked = (version: { flags: number }) =>
  isWeightsLocked(version.flags);
