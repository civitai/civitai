/**
 * The reference image selection a panel's regenerate opens with: null selects every image, and []
 * selects none, which blocks Generate until the user picks. A selection whose images are all
 * withheld comes back as [] with `selectionWithheld`, and must not read as "every image".
 */
export function storedImageSelection(
  metadata: { selectedImageIds?: unknown; selectionWithheld?: unknown } | null | undefined
): number[] | null {
  if (metadata?.selectionWithheld) return [];
  const ids = metadata?.selectedImageIds;
  return Array.isArray(ids) && ids.length > 0 ? (ids as number[]) : null;
}

/** Whether the user still has to pick the reference images to generate with. */
export const isImageSelectionEmpty = (selectedImageIds: number[] | null) =>
  selectedImageIds !== null && selectedImageIds.length === 0;

/** Whether Generate waits on the user to pick, when the picker is shown and nothing is picked. */
export const isGenerateBlockedBySelection = (
  needsImageSelection: boolean,
  selectedImageIds: number[] | null
) => needsImageSelection && isImageSelectionEmpty(selectedImageIds);

/**
 * The selection after the mentioned references change: the images of removed references drop out
 * and those of added ones come in. One left empty falls back to every image (null), unless nothing
 * was picked to begin with: that selection stays empty until the user picks.
 */
export function selectionAfterMentionChange(
  selectedImageIds: number[],
  removedImageIds: Set<number>,
  addedImageIds: number[]
): number[] | null {
  const next = selectedImageIds.filter((id) => !removedImageIds.has(id)).concat(addedImageIds);
  return next.length > 0 || selectedImageIds.length === 0 ? next : null;
}
