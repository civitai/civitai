import { mergeAttributes, Node } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { formatStickerToken, STICKER_JUMBO_LIMIT } from '~/shared/utils/sticker-token';

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    sticker: {
      /** Insert a sticker at the current selection. */
      setSticker: (attributes: { id: number; slug?: string }) => ReturnType;
    };
  }
}

/**
 * Tiptap node for a purchased sticker. Serializes to
 * `<span data-type="sticker" data-id="…">`, which the comment sanitizers already
 * permit — they override `allowedTags` to strip `img` but leave
 * `DEFAULT_ALLOWED_ATTRIBUTES`' `span: ['class','data-type','data-id','data-label',…]`
 * intact, the same mechanism @mentions ride on. That is why this is a span and
 * not an image: widening the comment allowlist to `img` would open a general
 * image-embed hole.
 *
 * Also what an article body is read and drawn with: its `contentJson` is built on the server from
 * the stored HTML, whose stickers were checked for ownership on save (`assertOwnsNewStickers`).
 */
export const StickerNode = Node.create({
  name: 'sticker',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      id: {
        default: null,
        // Only what `countStickerPlacements` reads as an id, so a sticker the ownership check cannot
        // see (`data-id=" 12"`) is never drawn.
        parseHTML: (element) => element.getAttribute('data-id')?.match(/^\d{1,9}$/)?.[0] ?? null,
        renderHTML: (attributes) => ({ 'data-id': attributes.id }),
      },
      // Carried for the text fallback and copy/paste; the id is authoritative.
      slug: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-label'),
        renderHTML: (attributes) => (attributes.slug ? { 'data-label': attributes.slug } : {}),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'span[data-type="sticker"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['span', mergeAttributes(HTMLAttributes, { 'data-type': 'sticker' })];
  },

  renderText({ node }) {
    const id = Number(node.attrs.id);
    return Number.isFinite(id) ? formatStickerToken(id) : '';
  },

  addCommands() {
    return {
      setSticker:
        (attributes) =>
        ({ commands }) =>
          commands.insertContent({
            type: this.name,
            attrs: { id: String(attributes.id), slug: attributes.slug ?? null },
          }),
    };
  },
});

/**
 * Same rule the chat and comment renderers apply: a block holding nothing but
 * stickers draws them large. Re-derived from the document rather than shared with
 * `parseStickerLines`, which reads a token string — here the source of truth is
 * the ProseMirror node.
 */
export function isJumboBlock(parent: PMNode) {
  let stickers = 0;
  let hasOtherContent = false;
  parent.forEach((child) => {
    if (child.type.name === 'sticker') stickers++;
    else if (child.isText ? !!child.text?.trim() : true) hasOtherContent = true;
  });
  return !hasOtherContent && stickers > 0 && stickers <= STICKER_JUMBO_LIMIT;
}
