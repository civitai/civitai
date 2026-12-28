/**
 * The stacking order of the layers drawn over one image's media box.
 *
 * Shared because the two files that set these numbers only make sense read
 * together. Both are page-context numbers on paper: what actually keeps them
 * off the app's own ladder (`shared/constants/app-layout.constants.ts`) is
 * `isolate` on `ImageStickerOverlay`'s surface div, which makes that div a
 * stacking context. Drop it and these escape.
 */

/** The owner's approve/decline, above every placed sticker; below the draft. */
export const PENDING_CONTROL_Z = 1000;

/**
 * The sticker being placed, above every pending control.
 *
 * Justin's call: whatever is under the cursor wins. The controls stay reachable
 * the moment the draft is put down or bought, and a draft only exists while
 * someone is actively arranging one.
 */
export const DRAFT_STICKER_Z = 2000;

/**
 * The beside chrome (`chromeBeside`), portalled to <body> and so on the page's own scale: above
 * the page content, below the sticky sub-nav (z-50), the header, the placement tray and every
 * dialog. Its position keeps it clear of those; this keeps it under them when it cannot, and
 * keeps the Buy Buzz dialog a Place press can open on top of the Place button.
 * The selected draft's bar takes +1, over its neighbour's.
 */
export const BESIDE_CHROME_Z = 40;
