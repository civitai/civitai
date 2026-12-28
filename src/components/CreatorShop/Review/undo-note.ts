/** The note an undone verdict carried, and the item it was written for. */
export type NoteRestore = { itemId: number; note: string };

/** The note to show once `selectedId` is selected: an undone verdict's note only on its own item. */
export const noteForSelection = (
  restore: NoteRestore | null,
  selectedId: number | null,
  savedNote: string
) => (restore && restore.itemId === selectedId ? restore.note : savedNote);
