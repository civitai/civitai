/**
 * Who may remove any item from a collection, not just their own: a manage holder (the owner and
 * moderators get manage too) or a moderator. `removeCollectionItem(s)` decides with this; the
 * collection page uses it to offer bulk removal.
 */
export function canRemoveAnyCollectionItem(
  permissions: { manage?: boolean } | null | undefined,
  isModerator?: boolean
) {
  return !!permissions?.manage || !!isModerator;
}
