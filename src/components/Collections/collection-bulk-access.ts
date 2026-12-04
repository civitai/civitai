import { canRemoveAnyCollectionItem } from '~/shared/utils/collection-item-removal';
import { CollectionType } from '~/shared/utils/prisma/enums';

export type OwnItemsKind = 'Model' | 'Article' | 'Post';

/**
 * The kind the collection page's "add from your library" picks for a collection, or undefined when
 * it uses the image picker or none. A collection that takes no existing entries gets none.
 */
export function ownItemsKindFor(
  type: CollectionType | null | undefined,
  metadata: { existingEntriesDisabled?: boolean | null }
): OwnItemsKind | undefined {
  if (metadata.existingEntriesDisabled) return undefined;
  if (
    type === CollectionType.Model ||
    type === CollectionType.Article ||
    type === CollectionType.Post
  )
    return type;
  return undefined;
}

/** Select mode removes in bulk, so it is offered only to whoever may remove any item. */
export function canSelectCollectionItems({
  type,
  permissions,
  isModerator,
}: {
  type: CollectionType | null | undefined;
  permissions: { manage?: boolean } | null | undefined;
  isModerator?: boolean;
}) {
  // Model3D items have no card data in the select-mode grid (getCollectionItemReviewData).
  return (
    canRemoveAnyCollectionItem(permissions, isModerator) &&
    !!type &&
    type !== CollectionType.Model3D
  );
}
