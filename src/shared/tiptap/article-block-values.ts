// Kept apart from article-blocks.ts so the sanitizer does not load the editor extensions.
export const PARAGRAPH_VARIANTS = ['lead', 'small', 'caption'] as const;
export type ParagraphVariant = (typeof PARAGRAPH_VARIANTS)[number];
export const QUOTE_VARIANTS = ['pull'] as const;
export const INDENTS = ['1', '2', '3', '4'] as const;
export const LINE_SPACINGS = ['tight', 'relaxed', 'double'] as const;
export type LineSpacing = (typeof LINE_SPACINGS)[number];
export const CALLOUT_KINDS = ['note', 'tip', 'warning'] as const;
export type CalloutKind = (typeof CALLOUT_KINDS)[number];
/** `images`: a row of captioned images, tighter than text columns and a sideways scroller on a phone. */
export const COLUMNS_LAYOUTS = ['images'] as const;
export type ColumnsLayout = (typeof COLUMNS_LAYOUTS)[number];
