import { Model3DStatus } from '~/shared/utils/prisma/enums';

/**
 * Status and deletion rule over a 3D model row already read: moderators see everything, the owner
 * sees their own (any status), others only Published and not deleted. Used where an image payload
 * carries its post's `model3dId` (`getVisibleModel3DIdForPost`, `getVisibleModel3DIds`). Reads keyed
 * by a 3D model's id use `canServeModel3DById`.
 */
export const canViewModel3d = ({
  status,
  deletedAt,
  ownerId,
  userId,
  isModerator = false,
}: {
  status: Model3DStatus;
  deletedAt: Date | null;
  ownerId: number;
  userId?: number;
  isModerator?: boolean;
}): boolean => {
  if (isModerator) return true;
  const isOwner = !!userId && ownerId === userId;
  if (isOwner) return true;
  if (status !== Model3DStatus.Published) return false;
  if (deletedAt) return false;
  return true;
};
