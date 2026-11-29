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
