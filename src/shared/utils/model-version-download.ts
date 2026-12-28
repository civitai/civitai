import { EntityAccessPermission } from '~/server/common/enums';
import { ModelUsageControl } from '~/shared/utils/prisma/enums';

/**
 * Whether a viewer's own EntityAccess row (its `permissions`, 0 with none) carries download access.
 * Never pass `hasEntityAccess` permissions: on an ungated version it grants every bit to everyone.
 */
export const holdsDownloadGrant = (heldPermissions: number) =>
  heldPermissions > 0 && (heldPermissions & EntityAccessPermission.EarlyAccessDownload) !== 0;

/**
 * Whether a viewer may download a version under its usage control. A buyer of download access keeps
 * it after the version turns generation-only, where nobody new can buy it (civitai/civitai#11653).
 */
export function isVersionDownloadableFor({
  usageControl,
  isOwnerOrMod,
  holdsDownload,
}: {
  usageControl: ModelUsageControl;
  isOwnerOrMod: boolean;
  holdsDownload: boolean;
}) {
  if (usageControl === ModelUsageControl.Download || isOwnerOrMod) return true;
  return usageControl === ModelUsageControl.Generation && holdsDownload;
}
