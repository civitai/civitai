import { generateJSON } from '@tiptap/html/server';
import { describe, expect, it } from 'vitest';
import { articleContentSchema } from '~/server/schema/article.schema';
import { articleContentJson } from '~/server/utils/article-content-json';
import { articleModerationText } from '~/server/services/article-ingestion.helpers';
import { getContentMedia } from '~/server/services/article-content-cleanup.service';
import { tiptapExtensions } from '~/shared/tiptap/extensions';
import { countStickerPlacements } from '~/shared/utils/sticker-token';
import { ARTICLE_BODY_SANITIZE_OPTIONS, sanitizeHtml } from '~/utils/html-sanitize-helpers';

type Json = { type?: string; attrs?: Record<string, unknown>; content?: Json[]; marks?: Json[] };

function find(node: Json, type: string): Json | undefined {
  if (node.type === type || node.marks?.some((mark) => mark.type === type)) return node;
  for (const child of node.content ?? []) {
    const found = find(child, type);
    if (found) return found;
  }
}

const IMAGE = '4f1c1f0e-1111-4222-8333-444455556666';
const imageTag = `<edge-media url="${IMAGE}" type="image" filename="a.png"></edge-media>`;

describe('article blocks, from the editor to the reader', () => {
  it.each([
    ['heading 4', '<h4 id="a">a</h4>', 'heading', { level: 4 }],
    ['justify', '<p style="text-align:justify">a</p>', 'paragraph', { textAlign: 'justify' }],
    [
      'a justified heading 4',
      '<h4 id="a" style="text-align:justify">a</h4>',
      'heading',
      { level: 4, textAlign: 'justify' },
    ],
    ['lead', '<p data-variant="lead">a</p>', 'paragraph', { variant: 'lead' }],
    ['small print', '<p data-variant="small">a</p>', 'paragraph', { variant: 'small' }],
    ['caption', '<p data-variant="caption">a</p>', 'paragraph', { variant: 'caption' }],
    ['indent', '<p data-indent="3">a</p>', 'paragraph', { indent: '3' }],
    ['spacing', '<p data-line-spacing="tight">a</p>', 'paragraph', { lineSpacing: 'tight' }],
    [
      'pull quote',
      '<blockquote data-variant="pull"><p>a</p></blockquote>',
      'blockquote',
      { variant: 'pull' },
    ],
    [
      'warning box',
      '<div data-type="callout" data-kind="warning"><p>a</p></div>',
      'callout',
      { kind: 'warning' },
    ],
    [
      'ticked item',
      '<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>a</p></li></ul>',
      'taskItem',
      { checked: true },
    ],
    ['superscript', '<p>x<sup>2</sup></p>', 'superscript', {}],
    ['subscript', '<p>x<sub>2</sub></p>', 'subscript', {}],
    [
      'columns',
      '<div data-type="columns"><div data-type="column"><p>a</p></div><div data-type="column"><p>b</p></div></div>',
      'columns',
      { layout: null },
    ],
    [
      'an image row',
      '<div data-type="columns" data-layout="images"><div data-type="column"><p>a</p></div><div data-type="column"><p>b</p></div></div>',
      'columns',
      { layout: 'images' },
    ],
  ])('keeps %s', (_, html, type, attrs) => {
    const saved = articleContentSchema.parse(html);
    expect(find(articleContentJson(saved), type)).toMatchObject(
      Object.keys(attrs).length ? { attrs } : {}
    );
    // A second save, as the service does after putting withheld images back, changes nothing.
    expect(articleContentSchema.parse(saved)).toBe(saved);
  });

  it('drops a value the editor cannot produce', () => {
    const saved = articleContentSchema.parse(
      '<p data-variant="huge" data-indent="99">a</p><div data-type="callout" data-kind="x"><p>b</p></div>'
    );
    expect(saved).not.toMatch(/huge|99/);
    const doc = articleContentJson(saved);
    expect(find(doc, 'paragraph')?.attrs).toMatchObject({ variant: null, indent: null });
    expect(find(doc, 'callout')?.attrs).toMatchObject({ kind: 'note' });
  });

  it.each([
    [
      'a script in a box',
      '<div data-type="callout" data-kind="tip"><script>x()</script><p>a</p></div>',
    ],
    [
      'handlers on new tags',
      '<h4 onclick="x()">a</h4><sup onmouseover="x()">b</sup><li onclick="x()">c</li>',
    ],
    [
      'CSS on new tags',
      '<h4 style="position:fixed;text-align:center">a</h4><blockquote data-variant="pull" style="position:fixed">b</blockquote>',
    ],
    [
      'CSS on boxes and columns',
      '<div data-type="callout" data-kind="tip" style="position:fixed" class="x">a</div><div data-type="columns" data-layout="images" style="z-index:9">b</div>',
    ],
    [
      'an attribute breakout',
      '<p data-variant="lead&quot; onclick=&quot;x()">a</p><div data-layout="images position:fixed">b</div>',
    ],
    [
      'form controls in a checklist',
      '<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><label><input type="text" autofocus onfocus="x()"></label><form action="//x.test"><button>a</button></form></li></ul>',
    ],
    ['a script link in a caption', '<p data-variant="caption"><a href="javascript:x()">a</a></p>'],
    [
      'styles beyond the text ones',
      '<span style="font-size:1.25em;background-image:url(//x.test);position:fixed">a</span><span style="font-size:999px">b</span>',
    ],
  ])('🔴 strips %s', (_, html) => {
    const saved = articleContentSchema.parse(html);
    expect(saved).not.toMatch(
      /script|onclick|onmouseover|onfocus|position|z-index|url\(|999px|class=|<(input|label|form|button)/i
    );
    expect(saved.replace(/<[^>]*>/g, '')).toMatch(/^a/);
  });

  it('leaves a plain list a plain list', () => {
    const doc = articleContentJson(articleContentSchema.parse('<ul><li><p>a</p></li></ul>'));
    expect(find(doc, 'bulletList')).toBeDefined();
    expect(find(doc, 'taskList')).toBeUndefined();
  });

  it('is stripped from bodies that did not opt in', () => {
    expect(
      sanitizeHtml(
        '<h4>a</h4><p data-variant="lead" data-indent="1" style="text-align:justify">b<sup>2</sup></p><ul data-type="taskList"><li data-checked="true">c</li></ul><div data-type="callout" data-kind="tip"><p>d</p></div><div data-type="columns"><div data-type="column"><p>e</p></div></div>',
        { allowBlurbs: true, allowTables: true }
      )
    ).toBe('a<p>b2</p><ul><li>c</li></ul><div><p>d</p></div><div><div><p>e</p></div></div>');
  });

  it('🔴 an image and its caption in a column are still scanned', () => {
    const saved = articleContentSchema.parse(
      `<div data-type="callout" data-kind="tip"><div data-type="columns"><div data-type="column"><p>${imageTag}</p><p data-variant="caption">caption words</p></div><div data-type="column"><p>side words</p></div></div></div>`
    );
    expect(getContentMedia(saved).map((image) => image.url)).toEqual([IMAGE]);
    const text = articleModerationText('t', saved);
    expect(text).toContain('caption words');
    expect(text).toContain('side words');
    expect(find(articleContentJson(saved), 'media')?.attrs).toMatchObject({ url: IMAGE });
  });
});

describe('stickers', () => {
  const stored = (id: string) =>
    sanitizeHtml(`<p>a <span data-type="sticker" data-id="${id}" data-label="wave"></span></p>`, {
      ...ARTICLE_BODY_SANITIZE_OPTIONS,
    });
  const idIn = (html: string) =>
    generateJSON(html, tiptapExtensions).content[0].content.find(
      (node: { type: string }) => node.type === 'sticker'
    ).attrs.id;

  it('keeps a sticker through the save and the read', () => {
    expect(idIn(stored('12'))).toBe('12');
  });

  // Number(' 12') is 12: read leniently, the renderer would draw a sticker the save never checked.
  it.each([' 12', '12 ', '1.2e1', '0xc', '1234567890'])(
    'draws no sticker for %j, which the ownership check does not count',
    (id) => {
      expect(countStickerPlacements(stored(id), 'span').size).toBe(0);
      expect(idIn(stored(id))).toBeNull();
    }
  );
});
