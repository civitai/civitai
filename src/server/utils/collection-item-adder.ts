import type { CollectionContributorPermissionFlags } from '~/server/services/collection.service';

/**
 * Who added a collection item, as the viewer may see it. The collection's owner and its managers
 * (moderators hold `manage` too) see every adder; anyone else sees only their own, which the
 * collection page needs to offer them Remove. Mirrored in
 * apps/feed-go/internal/feed/collection.go (collectionAddersVisible).
 */
export function collectionItemAddedByIdForViewer({
  addedById,
  permissions,
  viewerId,
}: {
  addedById: number | null | undefined;
  permissions: Pick<CollectionContributorPermissionFlags, 'isOwner' | 'manage'> | undefined;
  viewerId: number | undefined;
}): number | null {
  if (addedById == null) return null;
  if (permissions?.isOwner || permissions?.manage) return addedById;
  return viewerId !== undefined && addedById === viewerId ? addedById : null;
}
