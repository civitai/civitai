import { Node } from '@tiptap/core';
import { removeTags } from '~/utils/string-helpers';

export const AD_SLOT = 'adSlot';

/** Render-only: never in the editor schema, so it is never stored. */
export const AdSlotNode = Node.create({ name: AD_SLOT, group: 'block', atom: true });

type JsonNode = { type?: string; text?: string; content?: JsonNode[]; [key: string]: unknown };

// Lines, not words: short bullets and images take room a word count misses.
export const AD_SLOT_RULES = {
  /** Lines of reading before the first ad, and between ads. */
  gapLines: 20,
  /** Lines that must follow an ad, so none sits at the very end. */
  tailLines: 8,
  maxSlots: 3,
  wordsPerLine: 12,
  headingLines: 2,
  /** An image, video or embed. */
  mediaLines: 8,
};

const MEDIA = new Set([
  'image',
  'media',
  'youtube',
  'instagram',
  'strawPoll',
  'embed',
  'civitaiEmbed',
]);

function countWords(node: JsonNode): number {
  if (node.type === 'text') return node.text?.split(/\s+/).filter(Boolean).length ?? 0;
  return node.content?.reduce((sum, child) => sum + countWords(child), 0) ?? 0;
}

const countMedia = (node: JsonNode): number =>
  (MEDIA.has(node.type ?? '') ? 1 : 0) +
  (node.content?.reduce((sum, child) => sum + countMedia(child), 0) ?? 0);

function textLines(words: number) {
  return words ? Math.max(1, Math.ceil(words / AD_SLOT_RULES.wordsPerLine)) : 0;
}

function estimateLines(node: JsonNode): number {
  const children = node.content ?? [];
  switch (node.type) {
    case 'heading':
      return AD_SLOT_RULES.headingLines;
    case 'paragraph':
      return textLines(countWords(node)) + countMedia(node) * AD_SLOT_RULES.mediaLines;
    case 'codeBlock':
      return children
        .map((c) => c.text ?? '')
        .join('')
        .split('\n').length;
    case 'horizontalRule':
      return 1;
    case 'blurb': {
      const text = String((node.attrs as { text?: string } | undefined)?.text ?? '');
      return textLines(removeTags(text).split(/\s+/).filter(Boolean).length);
    }
    case 'tableRow':
      return Math.max(1, ...children.map(estimateLines));
  }
  if (MEDIA.has(node.type ?? '')) return AD_SLOT_RULES.mediaLines;
  return children.reduce((sum, child) => sum + estimateLines(child), 0);
}

/**
 * Puts ad slots at the ends of an article body's sections, just before a heading, spaced by
 * estimated lines read. Mid-section an ad can land between a paragraph and the link it leads into.
 */
export function insertAdSlots<T extends JsonNode>(doc: T): T {
  const blocks = doc.content ?? [];
  const lines = blocks.map(estimateLines);
  let remaining = lines.reduce((sum, n) => sum + n, 0);
  let sinceLast = 0;
  let slots = 0;
  const content: JsonNode[] = [];

  blocks.forEach((block, i) => {
    content.push(block);
    sinceLast += lines[i];
    remaining -= lines[i];
    const next = blocks[i + 1];
    if (
      next &&
      slots < AD_SLOT_RULES.maxSlots &&
      sinceLast >= AD_SLOT_RULES.gapLines &&
      remaining >= AD_SLOT_RULES.tailLines &&
      next.type === 'heading' &&
      block.type !== 'heading'
    ) {
      content.push({ type: AD_SLOT });
      slots++;
      sinceLast = 0;
    }
  });

  return slots ? { ...doc, content } : doc;
}
