import { describe, expect, test } from 'vitest';
import { AD_SLOT, AD_SLOT_RULES, insertAdSlots } from '~/components/RichTextEditor/ad-slots';

// 12 words a line (AD_SLOT_RULES.wordsPerLine), so `p(12 * n)` is n lines; a heading is 2.
const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(' ');
const p = (n: number) => ({ type: 'paragraph', content: [{ type: 'text', text: words(n) }] });
const heading = { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Part' }] };
const media = { type: 'media', attrs: { url: 'x' } };
// The article parser keeps an inline image inside its paragraph.
const imageParagraph = (n: number) => ({
  type: 'paragraph',
  content: [
    { type: 'text', text: words(n) },
    { type: 'image', attrs: { src: 'x' } },
  ],
});
const list = (items: number, wordsEach: number) => ({
  type: 'bulletList',
  content: Array.from({ length: items }, () => ({ type: 'listItem', content: [p(wordsEach)] })),
});
type DocNode = {
  type: string;
  text?: string;
  attrs?: Record<string, unknown>;
  content?: DocNode[];
};
const doc = (...content: DocNode[]) => ({ type: 'doc', content });

const layout = (d: { content?: { type?: string }[] }) =>
  insertAdSlots(d).content!.map((node) => (node.type === AD_SLOT ? 'AD' : node.type));

describe('insertAdSlots', () => {
  test('a short article gets no ads', () => {
    const short = doc(p(120), heading, p(60));
    expect(insertAdSlots(short)).toBe(short);
  });

  test('ads go only at the end of a section, before the next heading', () => {
    expect(layout(doc(p(120), p(120), heading, p(120)))).toEqual([
      'paragraph',
      'paragraph',
      'AD',
      'heading',
      'paragraph',
    ]);
    // No headings, no section ends: a long article without them gets none.
    expect(layout(doc(p(240), p(240), p(240)))).toEqual(['paragraph', 'paragraph', 'paragraph']);
  });

  test('ads are spaced by lines read and capped', () => {
    // 10 lines a section: an ad after every second one.
    const sections = Array.from({ length: 20 }, () => [heading, p(96)]).flat();
    const adAt = insertAdSlots(doc(...sections)).content!.flatMap((node, i) =>
      node.type === AD_SLOT ? [i] : []
    );

    expect(adAt).toHaveLength(AD_SLOT_RULES.maxSlots);
    expect(adAt).toEqual([4, 9, 14]);
  });

  test('each bullet takes at least a line, so a list of short ones counts as long', () => {
    // 60 words either way: 20 lines as bullets, 5 as one paragraph.
    expect(layout(doc(list(20, 3), heading, p(120)))).toEqual([
      'bulletList',
      'AD',
      'heading',
      'paragraph',
    ]);
    expect(layout(doc(p(60), heading, p(120)))).toEqual(['paragraph', 'heading', 'paragraph']);
  });

  test('images and videos count toward the gap', () => {
    expect(layout(doc(p(48), media, media, heading, p(120)))).toEqual([
      'paragraph',
      'media',
      'media',
      'AD',
      'heading',
      'paragraph',
    ]);
    // 12 lines (4 of text, 8 of image), then an 8-line image: 20 in all.
    expect(layout(doc(imageParagraph(48), imageParagraph(0), heading, p(120)))).toEqual([
      'paragraph',
      'paragraph',
      'AD',
      'heading',
      'paragraph',
    ]);
  });

  test('no ad in the last lines of an article', () => {
    // After the gap: the heading and 5 lines are 7, one short of the tail; 6 lines reach it.
    expect(layout(doc(p(240), heading, p(60)))).toEqual(['paragraph', 'heading', 'paragraph']);
    expect(layout(doc(p(240), heading, p(72)))).toEqual([
      'paragraph',
      'AD',
      'heading',
      'paragraph',
    ]);
  });

  test('an ad never splits a heading from its section', () => {
    expect(layout(doc(p(216), heading, heading, p(120)))).toEqual([
      'paragraph',
      'heading',
      'heading',
      'paragraph',
    ]);
  });
});
