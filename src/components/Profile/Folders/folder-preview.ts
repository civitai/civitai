/** A folder page's "All" view shows each type's newest items in up to this many rows. */
export const folderPreviewRows = 2;
/** Fetched per type: two full rows up to 12 columns wide. */
export const folderPreviewLimit = 24;
export const folderPreviewCardMin = 240;
export const folderPreviewGap = 16;

/**
 * How many of the loaded items to show: at most `folderPreviewRows` rows, ending on a full one. A
 * short last row reads as missing items, so it stays only when it holds the last of the folder.
 */
export function folderPreviewCount({
  loaded,
  count,
  columns,
}: {
  loaded: number;
  count: number;
  columns: number;
}) {
  const slots = folderPreviewRows * columns;
  if (loaded >= slots) return slots;
  if (loaded >= count) return loaded;
  return Math.floor(loaded / columns) * columns || loaded;
}
