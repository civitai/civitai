/**
 * The key of an image's `metadata` that the kept-delete hide sets to its `hide` id. Server-owned: the
 * main app drops it from client image metadata (`OTHER_SERVER_OWNED_IMAGE_METADATA_KEYS`). The table's
 * `trg_image_kept_hide_drop_marker` drops it from any later write that names a block column (migration
 * `20271203120000_image_kept_hide_marker_drop`).
 */
export const KEPT_HIDE_MARKER = 'keptHide';
